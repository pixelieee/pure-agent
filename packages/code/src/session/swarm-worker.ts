// What a swarm knows of one of its workers, and how tokens are counted.
import { ToolError, type Usage } from "@pure-agent/core";
import { type AgentDef, sameAgent } from "./agents.js";
import type { Saved, WorkerFiles, WorkerInfo } from "./swarm-files.js";
import type { Waiting, Work } from "./swarm-queue.js";
import { ChangedFiles } from "./swarm-report.js";
import { Activity } from "./worker-activity.js";
import type { Worktree } from "./swarm-worktree.js";
import type { WorkerProcess } from "./worker.js";

/** A worker as its swarm has it. */
export interface Worker extends Saved {
  failures: number;
  /** Stands before the ids of its calls here: two workers', and two tasks', can be the same. */
  prefix: string;
  process?: WorkerProcess;
  /** Turns and tokens of the task it is on. */
  now: { turns: number; usage: Usage };
  /** What the user wrote to it during this task: the lead learns of it with the report. */
  told: string[];
  changed: ChangedFiles;
  /** What it does now. */
  activity: Activity;
  /** Goes off when it was silent for long; each sign of it starts it anew. */
  silence?: NodeJS.Timeout;
  /** Its last sign, in ms since 1970. */
  sign: number;
  /** Set while it is silent for long: whether the lead has that notice, or is still to get it. */
  quiet?: "due" | "told";
  /** Approval requests that the session's rules, or the user at the line prompt, decide on. */
  deciding: Set<string>;
  /** Approval requests that wait for the user's answer from outside. */
  asked: Set<string>;
  /** It was told to stop; it reports once its process has exited. */
  stopping?: boolean;
  /** The user told it to stop, not the lead. */
  byUser?: boolean;
  /** Aborts when its process has exited: nobody needs an answer to its questions any more. */
  gone?: AbortController;
  /** Its task while that has not begun; also of one that will not begin by itself any more. */
  waits?: Waiting;
  /** It never began. */
  fresh?: boolean;
  /** While it waits with a further task: what it was before. */
  earlier?: WorkerInfo["state"];
  /** What its tasks before the last one came to, while another worker waits for it. */
  works: (Work | undefined)[];
  /** Its own copy of the repository, if it has one. */
  tree?: Worktree;
  /** What its role adds to its system prompt; unset before its first process. */
  brief?: { text?: string };
  /** What it said last in this process, and in which of its tasks. */
  said?: { task: number; text: string };
  /** The files that its process writes, when the swarm's own are others by now (see Swarm.moveTo). */
  writes?: WorkerFiles;
}

/** No tokens. */
export const zero = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
/** Adds `u` to `to`. */
export const add = (to: Usage, u: Usage) => {
  for (const k of Object.keys(to) as (keyof Usage)[]) to[k] += u[k];
};
/** What counts against the swarm's limit. */
export const cost = (u: Usage): number => u.inputTokens + u.cacheWriteTokens + u.outputTokens;

/** A worker that does nothing yet, in the directory `cwd`, or in its own copy `tree`. */
export const newWorker = (info: Saved, cwd?: string, tree?: Worktree): Worker => ({
  ...info,
  ...(tree ? { tree, worktree: tree.dir } : {}),
  failures: 0,
  prefix: "",
  now: { turns: 0, usage: zero() },
  told: [],
  works: [],
  changed: new ChangedFiles(tree?.cwd ?? cwd),
  activity: new Activity(),
  sign: 0,
  deciding: new Set(),
  asked: new Set(),
});

/** A worker as others see it, with the task it is on. */
export function infoOf({ name, role, title, state, began, ended, activity, tasks, turns, usage, now, after, worktree }: Worker): WorkerInfo {
  const all = { ...usage };
  add(all, now.usage);
  const working = state === "working";
  return {
    name,
    role,
    ...(title ? { title } : {}),
    state,
    ...(after?.length ? { after: [...after] } : {}),
    ...(worktree ? { worktree } : {}),
    began,
    ...(ended !== undefined && !working && state !== "queued" ? { ended } : {}),
    ...(working ? activity.now() : {}),
    tasks,
    turns: turns + now.turns,
    usage: all,
  };
}

/** The role that the worker began with, among `roles` as they are now. Throws when it is not there any more. */
export function roleOf(w: Saved, roles: readonly AgentDef[]): AgentDef {
  const role = roles.find((r) => sameAgent(r, { name: w.role, file: w.roleFile }));
  if (role) return role;
  const named = roles.find((r) => r.name === w.role);
  // Before the file was saved with a worker, only its name was: whose role that is can't be told any more.
  const how = !named ? "is gone" : named.file && !w.roleFile ? "was saved by an earlier version of pure, without its file" : "is another one now";
  throw new ToolError(`${w.name}'s role ${w.role} ${how}. Start another worker.`);
}
