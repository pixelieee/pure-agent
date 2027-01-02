// What the lead is told of the workers that a conversation had before, when it goes on with a swarm: how far each came,
// as its own saved conversation says, and the last message of those whose report never reached the lead.
import type { LogEvent } from "@pure-agent/core";
import { quotedString } from "../common/quoted.js";
import type { Work } from "./swarm-queue.js";
import { ChangedFiles, failedWith, timesTold, workerReport } from "./swarm-report.js";
import { replay } from "./store.js";

/** A task in a worker's log. */
interface PastTask {
  changed: ChangedFiles;
  /** What the user told the worker meanwhile. */
  told: string[];
  /** Its last words. */
  text: string;
  /** How it ended, if the log says so. */
  done?: Extract<LogEvent, { type: "done" }>;
  error?: string;
}

/** The tasks of a worker's log. Throws when an event is not what it should be. */
function tasksOf(log: readonly LogEvent[], cwd?: string): PastTask[] {
  const tasks: PastTask[] = [];
  for (const event of replay(log, Infinity, true)) {
    const e = event as LogEvent; // replay() adds text and tool_call events, which only `changed` reads
    if (e.type === "user" && !e.steer) tasks.push({ changed: new ChangedFiles(cwd), told: [], text: "" });
    const t = tasks.at(-1);
    if (!t) continue;
    t.changed.see(e);
    if (e.type === "user" && e.by === "user" && typeof e.content === "string") t.told.push(e.content);
    if (e.type === "model_response") t.text = e.message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("") || t.text;
    if (e.type === "failure") t.error = e.message;
    if (e.type === "done") {
      if (typeof e.result !== "string") throw new Error("a result that is no text");
      t.done = e;
      t.text = e.result || t.text;
    }
  }
  return tasks;
}

/** How many tasks a worker's log has. */
export const taskCount = (log: readonly LogEvent[]): number => log.filter((e) => e.type === "user" && !e.steer).length;

/** Whether the last of a worker's `tasks` came to its own end, also when nobody was there to note it. */
export function finished(log: readonly LogEvent[], tasks: number): boolean {
  const past = tasksOf(log);
  return past.length >= tasks && past.at(-1)?.done?.stopReason === "end_turn";
}

/** What a worker said last in its task number `task`, by its log; undefined when that has no such task. Throws when it can't be read. */
export const saidIn = (log: readonly LogEvent[], task: number): string | undefined => tasksOf(log)[task - 1]?.text;

/** What a worker's last task came to, by its log; undefined when that can't be read or has none. */
export function lastTaskOf(read: () => readonly LogEvent[], cwd?: string): Work | undefined {
  try {
    return tasksOf(read(), cwd).at(-1);
  } catch {
    return undefined;
  }
}

/** The workers that a conversation has from before. */
export interface PastWorkers {
  /** Those whose start is in the lead's log, in that order. */
  started: readonly string[];
  /** The others in the folder are its workers too. The lead's log lacks a start when pure was killed before that step was saved. */
  others: boolean;
}

/** The names of the workers that the lead with the log `lead` started, in that order. */
export function startedWorkers(lead: readonly LogEvent[]): string[] {
  const calls = new Map<string, string>();
  const names = new Set<string>();
  for (const e of lead) {
    if (e.type === "model_response")
      for (const b of e.message.content) {
        if (b.type !== "tool_use" || b.name !== "agent") continue;
        // Without a swarm, the tool of that name has the field `agent`, and starts no worker.
        const input = b.input as { name?: unknown; agent?: unknown } | null;
        if (typeof input?.name === "string" && input.agent === undefined) calls.set(b.id, input.name.toLowerCase());
        else calls.delete(b.id);
      }
    else if (e.type === "tool_result") {
      const name = calls.get(e.id);
      calls.delete(e.id);
      if (name !== undefined && !e.isError) names.add(name);
    }
  }
  return [...names];
}

/** A worker from before, as the swarm kept it. */
export interface EarlierWorker {
  name: string;
  state: "done" | "stopped" | "failed";
  /** How many tasks it was given. */
  tasks: number;
  /** The last task whose report is in the lead's log, as far as that was noted. */
  reported?: number;
  /** Its own worktree, when that is there: the whole of it, and its directory in it. */
  tree?: { dir: string; cwd: string };
  /** Its conversation; `cut` when the end of it is missing. Throws when it can't be read. */
  read(): { log: readonly LogEvent[]; cut: boolean };
}

/** How a task ended, in the words for the lead. */
function ending(state: EarlierWorker["state"], task: PastTask | undefined): string {
  const stop = task?.done?.stopReason;
  if (state === "failed" || task?.error !== undefined) return task?.error ? failedWith(task.error) : "failed";
  if (stop === "end_turn") return "has finished";
  if (stop !== undefined && stop !== "interrupted") return `stopped before it finished (${/^\w{1,40}$/.test(stop) ? stop : "unknown"})`;
  return state === "done" && stop === undefined ? "has ended" : "was stopped before it finished";
}

/** One worker, for the lead with the log `lead`. A damaged log is no reason to keep the conversation from going on. */
function line(w: EarlierWorker, lead: readonly LogEvent[], cwd?: string): string {
  try {
    const where = w.tree ? ` It has its own worktree, ${quotedString(w.tree.dir, 1_000)}: what it changed is there.` : "";
    return cameSoFar(w, lead, w.tree?.cwd ?? cwd) + where;
  } catch {
    return `Worker ${w.name} ${ending(w.state, undefined)}. Its conversation can't be read: what it did is not known.`;
  }
}

function cameSoFar(w: EarlierWorker, lead: readonly LogEvent[], cwd?: string): string {
  const { log, cut } = w.read();
  const past = tasksOf(log, cwd);
  // The log is saved after each step: a task that was killed in its first one is not in it.
  const last = past.length >= w.tasks ? past.at(-1) : undefined;
  const noted = (w.reported ?? 0) >= w.tasks;
  if (!last && noted) return `Worker ${w.name} ${ending(w.state, undefined)}; you had its report.`;
  if (!last) return `Worker ${w.name} ${ending(w.state, undefined)}. Its last task is not in its conversation: what it did on that is not known.`;
  const how = ending(w.state, last);
  const { changed, told, text, done } = last;
  // pure can end after the lead's log was saved, and before that was noted. Several tasks can end with the same words.
  const inLog = text !== "" && sum(lead, (notice) => timesTold(notice, w.name, text)) >= past.filter((t) => t.text === text).length;
  if (inLog || noted) return `Worker ${w.name} ${how}; you had its report.`;
  const missing = cut || (!done && last.error === undefined) ? " What it did after its last saved step is not known." : "";
  const stop = w.state === "failed" ? "error" : (done?.stopReason ?? "error");
  return workerReport(w.name, past.length, `Worker ${w.name} ${how}.${missing}`, { stop, text, unread: [], refused: [] }, changed, told, false);
}

/** The sum of `times` over the swarm's notices in the lead's log. */
function sum(lead: readonly LogEvent[], times: (notice: string) => number): number {
  return lead.reduce((n, e) => (e.type === "notice" && e.source === "swarm" ? n + times(e.content) : n), 0);
}

/**
 * The notice's part about the workers from before; undefined when there are none. `lost`: the names of those whose files are
 * not there any more, which the lead is told once. `cwd`: the directory they worked in.
 */
export function earlierWorkers(
  workers: readonly EarlierWorker[],
  lost: readonly string[],
  lead: readonly LogEvent[],
  cwd?: string,
): string | undefined {
  const gone = lost
    .map((name) => `Worker ${name} can't be reached any more: it never began, or its conversation is lost and what it did is not known.`)
    .filter((text) => !sum(lead, (notice) => Number(notice.includes(text))));
  if (!workers.length && !gone.length) return undefined;
  return [
    "This conversation has workers from before. None of them is running now; send goes on with one, from its own conversation:",
    ...workers.map((w) => line(w, lead, cwd)),
    ...gone,
  ].join("\n\n");
}
