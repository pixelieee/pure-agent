// Work that goes on outside a run's own turns (AgentOptions.background): workers in other processes, a long build.
// The run takes in its reports before each model turn, and does not end while some of it is still going.
import { checkNotice } from "./notice.js";
import type { Runtime } from "./runtime.js";
import type { RunResult } from "./types.js";

/** What came in from background work since it was last asked for. */
export interface BackgroundReport {
  /** For the model, added before its next turn as a notice. */
  content: string;
  /** The notice's source. */
  source?: string;
  /** Agents that ended, each with its own usage: added to the run's result as its sub-agents are. */
  children?: NonNullable<RunResult["children"]>;
}

export interface Background {
  /** Whether anything is going on: true for as long as wait() would wait. Left out, it counts as yes until wait() says no. */
  readonly active?: boolean;
  /** What came in since the last call, or undefined. Asked before each model turn, again and again until there is none; what it returns is delivered. */
  take(): BackgroundReport | undefined;
  /**
   * Asked when the model ends its turn. True: take() has something, now or once the promise settles. False: nothing
   * is going on any more, so the run may end. `signal` aborts when the run is interrupted or the user steers it:
   * settle then, with either answer, and keep what has not been taken.
   */
  wait(signal: AbortSignal): Promise<boolean>;
  /**
   * The run is ending, for whatever reason: stop what is still going, since nothing would take it in, and settle once
   * it has stopped. The run's result waits for this, up to 10 seconds, and counts the reports that are left; the model
   * gets them in the next run. A run that ends with a last turn (AgentOptions.limitNotices) asks before that turn, early
   * enough that the wait takes none of its time, and once more after it. The turn has the reports that came by then, and
   * is told when something had not stopped. An error thrown here is dropped: say what the user must know in a report.
   * `interrupted`: the user stopped the run, or the signal that it was given did. Otherwise, work that is meant to outlast a run (a server) may go on.
   * `keep`: they stopped only the run, and its next one comes at once: what can go on without one may, and reports to that.
   */
  stop(end: { interrupted: boolean; keep?: boolean }): Promise<void>;
  /**
   * The run was sent a message, which it takes in before its next turn: whatever its calls wait for may go on beside it, so that
   * the turn comes soon. `now`: at once, as the run is about to be interrupted with `keep`.
   */
  steered?(now?: boolean): void;
  /** The conversation was just compacted: what the model has to know of what is going on, as the summary may not say it. */
  remind?(): BackgroundReport | undefined;
}

/** Tell the run's background work that a message came. Nothing that goes wrong in there may keep the message, or what comes with it, from the run. */
export function steered(rt: Runtime, now = false): void {
  try {
    rt.background()?.steered?.(now);
  } catch {
    // The message is read at the next turn all the same.
  }
}

/** Stop the run's background work for the user, beside whatever the run does. What goes wrong is dropped, as in stopBackground(). */
export async function stopWork(rt: Runtime): Promise<void> {
  try {
    await rt.background()?.stop({ interrupted: true });
  } catch {
    // The next run hears of what has not stopped.
  }
}

/** So many reports are taken in at once; any others wait for the next time. */
const REPORTS_MAX = 50;

/** Everything that came in, each report a notice of its own. */
export function* takeReports(background: Background): Generator<BackgroundReport> {
  for (let n = 0; n < REPORTS_MAX; n++) {
    const report = background.take();
    if (!report) return;
    yield report;
  }
}

/** Several kinds of background work as one: the run takes in what any of them reports, and waits while any is going. */
export function joinBackgrounds(...parts: Background[]): Background {
  return {
    get active() {
      return parts.some((p) => p.active !== false);
    },
    take() {
      for (const p of parts) {
        const report = p.take();
        if (report) return report;
      }
      return undefined;
    },
    async wait(signal) {
      // The first report ends the other waits too.
      const over = new AbortController();
      const either = AbortSignal.any([signal, over.signal]);
      try {
        return await new Promise<boolean>((resolve, reject) => {
          let left = parts.length;
          if (!left) resolve(false);
          for (const p of parts) p.wait(either).then((more) => (more ? resolve(true) : --left || resolve(false)), reject);
        });
      } finally {
        over.abort();
      }
    },
    async stop(end) {
      const ends = await Promise.allSettled(parts.map(async (p) => p.stop(end)));
      for (const e of ends) if (e.status === "rejected") throw e.reason;
    },
    steered(now) {
      for (const p of parts) p.steered?.(now);
    },
    remind() {
      const said = parts.flatMap((p) => p.remind?.() ?? []);
      if (said.length < 2) return said[0];
      return { content: said.map((r) => r.content).join("\n\n"), source: "background" };
    },
  };
}

/** How long a run that ends waits for its background work to stop. */
const BACKGROUND_STOP_MS = 10_000;

/** How long before the last turn of a run of `timeout` ms its background work is stopped: a quarter of a short limit. */
export const stopTime = (timeout: number): number => Math.min(BACKGROUND_STOP_MS, timeout / 4);

/** The model ended its turn: wait for a report, a steer, or the time `until`. False: there is nothing to go on with. */
export async function waitForBackground(rt: Runtime, until?: number): Promise<boolean> {
  const background = rt.background();
  if (!background) return false;
  const woken = new AbortController();
  rt.wake = () => woken.abort();
  // One more millisecond: a timer may fire just before the clock says so.
  const timer = until === undefined ? undefined : setTimeout(rt.wake, Math.max(0, until - Date.now()) + 1);
  const signal = AbortSignal.any([rt.signal, woken.signal]);
  // An interrupt or a steer goes on at once, also when wait() is slow to notice.
  const left = new Promise<boolean>((resolve) => {
    if (signal.aborted) resolve(false);
    else signal.addEventListener("abort", () => resolve(false), { once: true });
  });
  // In the last turn nothing that is sent now would be read before the run ends.
  if (background.active !== false && !rt.lastTurn) rt.emit({ type: "waiting" });
  try {
    const more = await Promise.race([background.wait(signal), left]);
    return !rt.signal.aborted && (more || woken.signal.aborted);
  } catch (err) {
    if (rt.signal.aborted) return false;
    if (woken.signal.aborted) return true; // it rejected because it was woken, as many APIs do
    throw err;
  } finally {
    clearTimeout(timer);
    rt.wake = undefined;
  }
}

/**
 * The run is ending: stop its background work, count what it reports, and log the report: the model sees it in
 * its last turn if that is still to come, else in the next run, also when that is in a resumed conversation.
 * Nothing here may change the run's outcome: not an error, nor work that has not stopped after `ms`. Returns whether all
 * of it has stopped.
 */
export async function stopBackground(rt: Runtime, ms = BACKGROUND_STOP_MS): Promise<boolean> {
  const background = rt.background();
  if (!background) return true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), Math.max(0, Math.min(ms, BACKGROUND_STOP_MS)));
  });
  let stopped = false;
  try {
    stopped = await Promise.race([
      background.stop({ interrupted: rt.signal.aborted && !rt.timedOut, ...(rt.keep ? { keep: true } : {}) }).then(() => true),
      late,
    ]).catch(() => false);
    for (const report of takeReports(background)) {
      rt.childRuns.push(...(report.children ?? []));
      rt.record({ type: "notice", ...checkNotice(report) });
    }
  } catch {
    // A report that is no notice (blank, say) has nothing for the model.
  } finally {
    clearTimeout(timer);
  }
  return stopped;
}
