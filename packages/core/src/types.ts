import type Anthropic from "@anthropic-ai/sdk";

export type Effort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Effort levels, least thinking first. */
export const EFFORT_LEVELS: readonly Effort[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * The level to send for `want` to a model that takes `levels`: `want` itself when it is among them
 * (or they are unknown or empty), else the highest level below it, else the lowest one.
 */
export function fitEffort(want: Effort, levels?: readonly string[]): Effort {
  const known = EFFORT_LEVELS.filter((l) => levels?.includes(l));
  if (!known.length || known.includes(want)) return want;
  return known.filter((l) => EFFORT_LEVELS.indexOf(l) <= EFFORT_LEVELS.indexOf(want)).at(-1) ?? known[0];
}
export type MessageParam = Anthropic.Beta.BetaMessageParam;
export type ContentBlockParam = Anthropic.Beta.BetaContentBlockParam;
export type ModelMessage = Anthropic.Beta.BetaMessage;
export type Content = string | ContentBlockParam[];

// ---------------------------------------------------------------------------
// Executor: where tools act. The local machine, a container, a remote sandbox.
// ---------------------------------------------------------------------------

export interface ExecResult {
  stdout: string;
  stderr: string;
  /** null when the process was killed or never started. */
  exitCode: number | null;
  /** Why it was killed, if it was ("timeout", "interrupted"). */
  killed?: string;
}

export interface DirEntry {
  name: string;
  dir: boolean;
  /**
   * A symlink or Windows junction. It may lead outside the working directory, so walks check it
   * with resolve() and don't descend into it. Unset means unknown: walks then check every entry
   * with resolve() and do enter linked dirs reported as dirs, down to a fixed depth.
   */
  symlink?: boolean;
}

export interface Executor {
  /** Absolute working directory, in the executor's own path syntax. */
  readonly cwd: string;
  readonly platform: "posix" | "win32";
  /** Shell used by exec(), named for the model ("bash", "PowerShell"). */
  readonly shell: string;
  exec(command: string, opts?: { cwd?: string; timeoutMs?: number; signal?: AbortSignal }): Promise<ExecResult>;
  /** Resolve a model-supplied path to an absolute path, or throw ToolError if it is not allowed. */
  resolve(path: string): Promise<string>;
  /**
   * Read a text file. Throws ToolError if it isn't valid UTF-8, unless `lossy` is set (then invalid
   * bytes become U+FFFD: fine for searching, never for a read-modify-write).
   */
  readFile(absPath: string, opts?: { lossy?: boolean }): Promise<string>;
  /** Creates parent directories as needed. */
  writeFile(absPath: string, content: string): Promise<void>;
  list(absPath: string): Promise<DirEntry[]>;
  exists(absPath: string): Promise<boolean>;
  dispose?(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/**
 * What a tool may do. "read" tools need no approval and run in parallel;
 * "write"/"exec" tools pass the agent's approval gate and run one at a time.
 */
export type Permission = "read" | "write" | "exec";

/** The JSON Schema subset used for tool inputs (also validated locally). */
export interface JSONSchema {
  type?: "object" | "string" | "integer" | "number" | "boolean" | "array";
  description?: string;
  properties?: Record<string, JSONSchema>;
  required?: string[];
  items?: JSONSchema;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
}

export interface ToolContext {
  exec: Executor;
  signal: AbortSignal;
  /** Path of the calling agent, e.g. "agent" or "lead/research#2". */
  agent: string;
  /** Forward events of a nested agent into the caller's stream. */
  emit(envelope: Envelope): void;
  /** Route inputs (approvals) to a nested run. Returns an unsubscribe function. */
  attach(send: (input: Input) => void): () => void;
}

export interface Tool<I = any> {
  name: string;
  description: string;
  inputSchema: JSONSchema;
  permission: Permission;
  /** Return text for the model. Throw ToolError for an expected failure the model should see. */
  run(input: I, ctx: ToolContext): Promise<string>;
}

/** An expected tool failure. Its message is returned to the model as an error result. */
export class ToolError extends Error {}

export interface ToolCall {
  id: string;
  name: string;
  input: unknown;
}

/**
 * Approval gate for "write"/"exec" calls. Return true/false, or "ask" to emit an
 * `approval_request` event and wait for an `approve` input on the run.
 */
export type CanUseTool = (call: ToolCall, tool: Tool, signal: AbortSignal) => boolean | "ask" | Promise<boolean | "ask">;

// ---------------------------------------------------------------------------
// Runs: inputs in, events out
// ---------------------------------------------------------------------------

export type Input =
  /** Add a user message at the next turn boundary. */
  | { type: "steer"; content: Content }
  /** Answer an approval_request. */
  | { type: "approve"; id: string; allow: boolean; reason?: string }
  /** Stop the run (also aborts nested agents). */
  | { type: "interrupt" };

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export type StopReason = "end_turn" | "max_tokens" | "max_turns" | "refusal" | "interrupted";

export interface RunResult {
  /** Text of the last assistant message that had text. */
  result: string;
  stopReason: StopReason;
  turns: number;
  usage: Usage;
}

/**
 * Durable events: the append-only log. Everything the model sees is derived from it
 * (`fold(log)`), so a run can be saved, resumed and replayed exactly.
 */
export type LogEvent =
  | { type: "user"; content: Content; steer?: boolean }
  | { type: "model_response"; message: ModelMessage }
  | { type: "tool_result"; id: string; name: string; output: string; isError: boolean }
  | { type: "approval"; id: string; allow: boolean; reason?: string }
  | ({ type: "done" } & RunResult);

/** Ephemeral events: streaming and progress, not part of the log. */
export type LiveEvent =
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  | { type: "tool_call"; id: string; name: string; input: unknown }
  | { type: "approval_request"; id: string; name: string; input: unknown; permission: Permission }
  | { type: "retry"; reason: string }
  | { type: "fallback"; from: string; to: string };

export type AgentEvent = LogEvent | LiveEvent;

export interface Envelope {
  /** Monotonic within the stream being read (re-numbered when forwarded upward). */
  seq: number;
  /** Which agent produced it: "agent", "lead/research#2", ... */
  agent: string;
  /** Milliseconds since epoch. */
  time: number;
  event: AgentEvent;
}

export interface Run extends AsyncIterable<Envelope> {
  send(input: Input): void;
  /** Resolves when the run ends; rejects on API errors. */
  readonly result: Promise<RunResult>;
}
