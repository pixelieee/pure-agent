// What becomes of messages that a worker ended without reading: it goes on with them, or the user gets back what they wrote.
// The lead is never given the user's words that no worker has read: they were not said to it.
import type { AgentEvent } from "@pure-agent/core";
import { allowed } from "./swarm-report.js";
import type { WorkerEnd } from "./worker.js";

/** Ends after which a worker can take another task: it came to its end, or to a limit of that one task. */
const GOES_ON: readonly WorkerEnd["stop"][] = ["end_turn", "max_turns", "max_tokens"];

/** What a worker's end leaves of the messages to it. */
export interface Leftover {
  /** It goes on with what it has not read, as its next task. */
  goOn: boolean;
  /** What the user wrote that it has read: for the lead's report on this task. */
  told: string[];
  /** What the user wrote that it goes on with: for the report on the next task. */
  later: string[];
  /** What the user wrote that nobody has read: the user gets it back. */
  back: string[];
}

/** `told`: all that the user wrote to it meanwhile, what it has not read last. `may`: nobody stopped it, and the swarm still runs. */
export function leftover(
  end: Pick<WorkerEnd, "stop" | "unread" | "refused" | "taskRefused" | "started">,
  told: readonly string[],
  may: boolean,
): Leftover {
  const goOn = may && end.unread.length > 0 && GOES_ON.includes(end.stop);
  const unread = end.unread.flatMap((m) => (m.byUser ? [m.text] : []));
  const read = allowed(told.slice(0, Math.max(0, told.length - unread.length)), end);
  if (goOn) return { goOn, told: read, later: unread, back: [] };
  return end.started ? { goOn, told: read, later: [], back: unread } : { goOn, told: [], later: [], back: [...read, ...unread] };
}

/** Whether its work is not done at this end. `before`: it was cut short, and has gone on with the user's words only. Then only the lead can say that it is enough. */
export const cutShort = (end: Pick<WorkerEnd, "stop" | "heardLead">, before = false): boolean =>
  end.stop !== "end_turn" || (before && !end.heardLead);

/** What the user writes to a worker that waits to start, as it stands at the end of its task. */
export const userAdds = (message: string): string => `The user adds:\n${message}`;

/** The task without what the user added and gets back. It was added last, so it is taken from the end: the lead's own words may look the same. */
export const withoutAdded = (task: string, back: readonly string[]): string =>
  back.reduceRight((t, m) => {
    const added = `\n\n${userAdds(m)}`;
    const at = t.lastIndexOf(added);
    return at < 0 ? t : t.slice(0, at) + t.slice(at + added.length);
  }, task);

/** The user gets back what they wrote, after a note on how the worker ended. */
export const givenBack = (back: readonly string[]): string =>
  back.length ? ` It has not read your ${back.length === 1 ? "message" : "messages"}: ${back.map((m) => `"${m}"`).join(" · ")}` : "";

/** The event of a worker's end. `back`: what the user wrote to it that nobody has read. */
export function endEvent(path: string, { stop, usage, error }: Pick<WorkerEnd, "stop" | "usage" | "error">, back: string[]): AgentEvent {
  return { type: "subagent_end", path, stopReason: stop, usage, ...(error ? { error } : {}), ...(back.length ? { unread: back } : {}) };
}
