// What a swarm is made with: its limits, the roles its workers can have, and who decides on their calls.
import type { Tool, ToolCall } from "@pure-agent/core";
import type { AgentDef } from "./agents.js";
import type { PastWorkers } from "./swarm-earlier.js";
import type { Worktrees } from "./swarm-worktree.js";
import type { WorkerStart } from "./worker.js";

export const SWARM_DEFAULTS = { workers: 4 } as const;

/** Decides a worker's write or command, as the session's own calls are decided; "ask" puts it to the user. */
export type SwarmGate = (
  call: ToolCall,
  tool: Pick<Tool, "name" | "permission">,
  signal: AbortSignal,
  opts: { ask?: string; from: string },
) => boolean | "ask" | { deny: string } | Promise<boolean | "ask" | { deny: string }>;

/**
 * Why a call is asked about each time, with no "always" for it and none that covers it: a worker (`from`) starts its MCP servers
 * itself, so one can be another than the session's of that name. Undefined for any other call.
 */
export const asksEachTime = (tool: string, from?: string): string | undefined =>
  from !== undefined && tool.startsWith("mcp__") ? "a worker's MCP calls ask each time" : undefined;

export interface SwarmOptions {
  /** Where the workers' logs are kept; made when the first worker starts. */
  dir: string;
  /** The directory that the workers work in. Default: this process's. */
  cwd?: string;
  /** The workers that the conversation has in `dir` already. Default: none. */
  past?: PastWorkers;
  /** What a new worker can be, as the lead was told; the first is the default. Asked at each start. */
  offered(): readonly AgentDef[];
  /** The roles as they are now: a worker starts each of its tasks with its own role as it is then. */
  roles(): readonly AgentDef[];
  /** For workers that get their own copy of the repository. Default: none can. */
  worktrees?: Worktrees;
  /** The process for a worker's task: `file` is its session log, `prompt` a file with its role's text, `cwd` its directory in its own copy. */
  launch(role: AgentDef, file: string, prompt?: string, cwd?: string): Omit<WorkerStart, "task" | "onEvent">;
  gate: SwarmGate;
  /** Workers busy at once; one more waits for room. Default 4. */
  workers?: number;
  /** Tokens for all workers together (input not read from the cache, and output). Default: no limit. */
  tokens?: number;
  /** Milliseconds without an event of a worker after which the lead is told. Default: 5 minutes. */
  silence?: number;
  /** A line for the user when a worker ends. */
  note?(text: string): void;
}

/** A worker that failed this many times in a row is not started again. */
export const MAX_FAILURES = 3;
