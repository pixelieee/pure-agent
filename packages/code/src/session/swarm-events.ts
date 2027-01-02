// What a swarm tells of a worker's start and end: the events for a client, and the entry in the lead's `done`.
import type { BackgroundReport, Envelope } from "@pure-agent/core";
import type { Worker } from "./swarm-worker.js";
import type { WorkerEnd } from "./worker.js";

type Of<T extends Envelope["event"]["type"]> = Extract<Envelope["event"], { type: T }>;

const about = ({ role, title }: Worker) => ({ depth: 1, role, ...(title ? { title } : {}) });

/** The worker waits for its turn: for those in `after`, or for room. */
export const queuedEvent = (path: string, w: Worker, after: readonly string[]): Of<"subagent_queued"> => ({
  type: "subagent_queued",
  path,
  ...about(w),
  after: [...after],
});

/** One of its tasks begins. Whose work it builds on is told with the first. */
export const startEvent = (path: string, w: Worker): Of<"subagent_start"> => ({
  type: "subagent_start",
  path,
  ...about(w),
  ...(w.after && w.tasks === 1 ? { after: w.after } : {}),
  ...(w.worktree ? { worktree: w.worktree } : {}),
});

/** What a task used and how it ended, for the lead's `done`. */
export const childOf = (path: string, end: WorkerEnd, stopped: boolean): NonNullable<BackgroundReport["children"]>[number] => ({
  path,
  usage: end.usage,
  stopReason: stopped ? "interrupted" : end.stop,
  ...(end.error ? { error: end.error } : {}),
  ...end.origin,
});
