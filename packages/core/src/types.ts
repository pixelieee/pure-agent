// The agent's own types: executors, tools, runs and the log. Model-level types come from @pure-agent/ai.
import type { Content, ImageBlock, ModelEvent, ModelMessage, TextBlock, ToolDefinition, Usage } from "@pure-agent/ai";
import type { HookRecord } from "./hooks.js";
import type { CompactionRecord, CompactionTrigger } from "./compaction.js";
import type { CatalogRecord } from "./deferred.js";
import type { InstructionsRecord } from "./instructions.js";

// Re-exported: they appear in this package's own signatures.
export type {
  Content,
  ContentBlock,
  ContentBlockParam,
  Effort,
  ImageBlock,
  JSONSchema,
  Message,
  MessageParam,
  ModelEvent,
  ModelMessage,
  Provider,
  TextBlock,
  ToolDefinition,
  Usage,
} from "@pure-agent/ai";

// ---------------------------------------------------------------------------
// Executor: where tools act. The local machine, a container, a remote sandbox.
// ---------------------------------------------------------------------------

export interface ExecResult {
  /** What the command printed. An executor may keep only the start and the end of a long output (see `printed`). */
  stdout: string;
  stderr: string;
  /** How many characters the command printed, kept or not. Unset: all of them were kept. */
  printed?: { stdout: number; stderr: number };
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

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onOutput?: (text: string) => void;
}

export interface Executor {
  /** Absolute working directory, in the executor's own path syntax. */
  readonly cwd: string;
  readonly platform: "posix" | "win32";
  /** Shell used by exec(), named for the model ("bash", "PowerShell"). */
  readonly shell: string;
  /**
   * Runs `command` with an empty stdin: the shell tool tells the model a read gets end of file. `onOutput` gets
   * stdout and stderr as they come, decoded, interleaved in arrival order (for display; the result holds them apart).
   */
  exec(command: string, opts?: ExecOptions): Promise<ExecResult>;
  /** Resolve a model-supplied path to an absolute path, or throw ToolError if it is not allowed. */
  resolve(path: string): Promise<string>;
  /**
   * Read a text file. Throws ToolError if it isn't valid UTF-8, unless `lossy` is set (then invalid
   * bytes become U+FFFD: fine for searching, never for a read-modify-write).
   */
  readFile(absPath: string, opts?: { lossy?: boolean }): Promise<string>;
  /** Creates parent directories as needed. */
  writeFile(absPath: string, content: string): Promise<void>;
  /**
   * Hold a file while it is read, changed and written, so that no other agent's edit is lost in between: waits until nobody
   * else holds it, and returns what lets it go. Rejects when `signal` aborts first. Unset: nothing else changes the files.
   */
  lock?(absPath: string, signal?: AbortSignal): Promise<() => Promise<void>>;
  list(absPath: string): Promise<DirEntry[]>;
  exists(absPath: string): Promise<boolean>;
  dispose?(): Promise<void>;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/**
 * What a tool may do. "read" tools need no approval, and neighbouring calls of them run in parallel (see Tool.mayChange);
 * "write"/"exec" tools pass the agent's approval gate and run one at a time.
 */
export type Permission = "read" | "write" | "exec";

export interface ToolContext {
  exec: Executor;
  /** How deep the calling agent is: 0 for the top-level agent, 1 for its sub-agents. */
  depth?: number;
  /** Whether the calling agent has background work (AgentOptions.background), which can tell it of an end after the call. A sub-agent and a fork have none. */
  background?: boolean;
  signal: AbortSignal;
  /** Path of the calling agent, e.g. "agent" or "lead/research#2". */
  agent: string;
  /** Forward events of a nested agent into the caller's stream. */
  emit(envelope: Envelope): void;
  /** Route inputs (approvals) to a nested run. Returns an unsubscribe function. */
  attach(send: (input: Input) => void): () => void;
  /**
   * Ask the user and wait for the answer (AgentOptions.askUser decides who answers). Throws ToolError when nobody
   * can answer, in a sub-agent, and on interrupt.
   */
  ask?(questions: Question[]): Promise<Answer>;
  /**
   * Show what the call is producing while it runs (the shell tool: stdout and stderr as they come). Display only:
   * it goes out as `tool_output` live events, never to the model, which gets the tool's result.
   */
  output?(text: string): void;
  /**
   * For a tool that returns before its work is done, without the model having asked for that: the calls behind this one in the
   * same turn were written for after it, so those that may change something do not run, and have `why` as their result.
   */
  holdRest?(why: string): void;
}

/** A question for the user (ToolContext.ask). Without options the answer is free text. */
export interface Question {
  question: string;
  header?: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
}

/** Per question, in order: the chosen labels or the typed text ([] = skipped). Or the questions were dismissed. */
export type Answer = { answers: string[][] } | { dismissed: true; reason?: string };

/** Answers questions in-process, or returns "client" to emit a question_request and wait for an `answer` input. */
export type AskUser = (questions: Question[], signal: AbortSignal) => Answer | "client" | Promise<Answer | "client">;

/** What a tool returns to the model: text, or text and image blocks (a screenshot, a rendered page). */
export type ToolOutput = string | (TextBlock | ImageBlock)[];

// biome-ignore lint/suspicious/noExplicitAny: a Tool[] holds tools with different inputs; with unknown, none would fit
export interface Tool<I = any> extends ToolDefinition {
  permission: Permission;
  /** Starts a sub-agent (asTool()): withheld from, and refused to, agents at the depth limit. */
  spawns?: boolean;
  /**
   * With `permission: "read"`: a call may change something all the same, though nobody has to approve it (a message to
   * another process, a tool of a server that the user trusts). Such calls run one at a time, and beforeTools is told of each.
   */
  mayChange?: boolean;
  /** Return the output for the model. Throw ToolError for an expected failure the model should see. */
  run(input: I, ctx: ToolContext): Promise<ToolOutput>;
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
 * `approval_request` event and wait for an `approve` input on the run. `opts.ask` is set when a PreToolUse hook
 * asked for approval (then any call, read ones too, comes here): a gate that can ask a person should return "ask".
 */
/**
 * Decides a write/exec call: true runs it, false denies it, "ask" asks the client (an approval_request), and
 * `{ deny }` denies it with that text as the tool result, telling the model why.
 */
export type CanUseTool = (
  call: ToolCall,
  tool: Tool,
  signal: AbortSignal,
  opts?: { ask?: string },
) => boolean | "ask" | { deny: string } | Promise<boolean | "ask" | { deny: string }>;

// ---------------------------------------------------------------------------
// Runs: inputs in, events out
// ---------------------------------------------------------------------------

export type Input =
  /** Add a user message at the next turn boundary. `by` goes into its log event: who wrote it, where several may. */
  | { type: "steer"; content: Content; by?: string }
  /**
   * Add context for the model before its next turn, as a notice (see `Agent.notice`). Unlike a steer it does
   * not keep a finishing run going: a notice still pending when a run ends goes with the next run's first turn.
   */
  | { type: "notice"; content: string; source?: string }
  /** Answer an approval_request. */
  | { type: "approve"; id: string; allow: boolean; reason?: string }
  /** Answer a question_request: per question the chosen labels or typed text. Without `answers`, a dismissal. */
  | { type: "answer"; id: string; answers?: string[][]; reason?: string }
  /**
   * Stop the run (also aborts nested agents). `keep`: what can go on in the background without a run does, as the user only wants
   * to say something else now: send it as the next task.
   */
  | { type: "interrupt"; keep?: boolean };

/**
 * "blocked": a UserPromptSubmit hook refused the prompt, which never reached the model; or a tool hook stopped the
 * run (HookResult.stop) once the results of the calls were in. "timeout": AgentOptions.timeout went off.
 */
export type StopReason = "end_turn" | "max_tokens" | "max_turns" | "timeout" | "output_invalid" | "refusal" | "interrupted" | "blocked";

/** How a sub-agent ended: its run's stop reason, or "error" when the run failed instead of returning. */
export type ChildStop = StopReason | "error";

/** What Agent.aside() returns: the reply's text, how it stopped, the tools it tried (never run), its tokens. */
export interface AsideResult {
  text: string;
  stopReason: string;
  tools: string[];
  usage: Usage;
}

/** Which model used an entry's tokens, and when (milliseconds since epoch). Missing in logs from before pure kept them. */
export interface UsageOrigin {
  /** The provider's name (see Provider). */
  provider?: string;
  /** The model's id, as the API gave it. */
  model?: string;
  time?: number;
}

export interface RunResult {
  /** Text of the last assistant message that had text. */
  result: string;
  stopReason: StopReason;
  turns: number;
  /** Tokens of this run, its sub-agents' included. */
  usage: Usage;
  /** Calls the permission check (canUseTool) denied in this run, in order. Absent when there were none. */
  denied?: { id: string; name: string }[];
  /** With AgentOptions.output: the valid structured_output input the run ended with. */
  structured?: unknown;
  /**
   * The sub-agents this run started (asTool()), each with its own usage, the provider and model of its last answer, and the
   * time it ended. The usage has that of its own sub-agents in it, whatever their models. A replay with
   * the recorded results starts none, so it has none.
   */
  children?: ({ path: string; usage: Usage; stopReason: ChildStop; error?: string } & UsageOrigin)[];
}

/** A model turn, as logged. The model's id is in the message. */
export type ModelResponse = { type: "model_response"; message: ModelMessage } & Omit<UsageOrigin, "model">;

/**
 * Durable events: the append-only log. Everything the model sees is derived from it
 * (`fold(log)`), so a run can be saved, resumed and replayed exactly.
 */
export type LogEvent =
  | { type: "user"; content: Content; steer?: boolean; by?: string }
  | ModelResponse
  /** The text of an answer that an interrupt or the run's timeout cut off, as far as it had come; no `model_response` follows. */
  | { type: "partial_response"; text: string }
  | { type: "tool_result"; id: string; name: string; output: ToolOutput; isError: boolean }
  /** Context the harness added for the model; fold() appends it to the last user message as a notice block. */
  | { type: "notice"; content: string; source?: string }
  | { type: "approval"; id: string; allow: boolean; reason?: string }
  /** What a hook did (see hooks.ts): refused, rewrote, asked, added context, or failed. */
  | HookRecord
  /** Instruction files: the snapshot for the conversation (start), or files edited since (change). */
  | InstructionsRecord
  /** Deferred tools: the catalog for the conversation (start), or what was added and removed since (change). */
  | CatalogRecord
  /** A compaction: a successful one starts an epoch (see fold()); a failed one records why. */
  | CompactionRecord
  /**
   * A model request was sent again: the provider retried it (a failed connection, a 5xx, no answer), or the run
   * did (a stream that stalled or broke off). Kept with the time, for finding out later what happened; the model
   * never sees it.
   */
  | { type: "retry"; reason: string; time: number }
  /** The run failed (run.result rejects with this error): the last entry of that run, in place of `done`. */
  | { type: "failure"; message: string; retryable: boolean; time: number }
  | ({ type: "done" } & RunResult);

/** Ephemeral events: streaming and progress, not part of the log. */
export type LiveEvent =
  | ModelEvent
  | { type: "tool_call"; id: string; name: string; input: unknown }
  /** Output a running call produced (ToolContext.output), for display; its tool_result still holds the result. */
  | { type: "tool_output"; id: string; delta: string }
  | { type: "approval_request"; id: string; name: string; input: unknown; permission: Permission; reason?: string }
  /** A tool asks the user (ToolContext.ask): `id` is the call's id, with #2, #3 for further asks in that call. */
  | { type: "question_request"; id: string; questions: Question[] }
  | { type: "fallback"; from: string; to: string }
  /** The model ended its turn, and the run only waits for the work beside it, until the agent's next event. Not in its last turn. */
  | { type: "waiting" }
  /** A compaction started; its `compaction` log event follows. `tokens`: the estimated request size. */
  | { type: "compaction_start"; trigger: CompactionTrigger; tokens: number }
  /**
   * Automatic compaction stopped: three failed in a row (`breaker`; until a manual or overflow one succeeds), or
   * three in a row came within three model turns of each other (`refill`; for the rest of the run).
   */
  | { type: "compaction_paused"; reason: "breaker" | "refill" }
  /**
   * A sub-agent started (asTool()); its own events follow under `path`. `role`: what kind of agent it is, the tool's name.
   * `after`: the agents of a swarm whose work it builds on.
   */
  | { type: "subagent_start"; path: string; depth: number; role: string; title?: string; after?: string[] }
  /**
   * An agent of a swarm waits to start: for those named in `after`, which have to be done first, or for room. Its
   * `subagent_start` follows, or a `subagent_end` when it will not start.
   */
  | { type: "subagent_queued"; path: string; depth: number; role: string; title?: string; after: string[] }
  /**
   * A sub-agent ended; its usage is also in the caller's result. "error": its run failed (a provider error), with
   * the message in `error` and the usage of what it did before. `unread`: what the user wrote to it that it ended without
   * reading, and that nobody else gets.
   */
  | { type: "subagent_end"; path: string; stopReason: ChildStop; usage: Usage; error?: string; unread?: string[] };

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
