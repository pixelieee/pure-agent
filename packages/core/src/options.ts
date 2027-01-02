// What an agent can be given: the options of `new Agent()` and of `stream()`, and what each one means.
import type { AnthropicProviderOptions, JSONSchema, Provider } from "@pure-agent/ai";
import type { Background } from "./background.js";
import type { CompactionOptions } from "./compaction.js";
import type { DeferredTools } from "./deferred.js";
import type { Hook } from "./hooks.js";
import type { InstructionLoader } from "./instructions.js";
import type { Skill } from "./skills.js";
import type { AskUser, CanUseTool, Effort, Executor, LogEvent, Tool } from "./types.js";

export interface AgentOptions {
  /** Name used as the root of event paths. Default "agent". */
  name?: string;
  /** Default claude-opus-5-5. */
  model?: string;
  /** Default "high". */
  effort?: Effort;
  /**
   * Groups this conversation's requests for the provider's prompt cache (OpenAI's prompt_cache_key). Default: a
   * random key per agent, kept by fork(), continueWith() and sub-agents, which share the conversation's prefix.
   */
  cacheKey?: string;
  /** System prompt. Default: defaultSystemPrompt(executor). */
  system?: string;
  /**
   * Text added at the very end of the system prompt, after the instruction files, the skills listing and the
   * catalog, so two runs that differ only in it share the rest of the cached prefix. Not passed to sub-agents.
   */
  appendSystem?: string;
  /** Default: coreTools (read, write, edit, shell). [] for a tool-less agent. */
  tools?: Tool[];
  /** Where tools act. Default: a LocalExecutor at `cwd`. */
  executor?: Executor;
  /** Shortcut for `executor: new LocalExecutor(cwd)`. */
  cwd?: string;
  /** Max model turns per run. Unlimited unless set. */
  maxTurns?: number;
  /**
   * A structured result: the agent gets a `structured_output` tool whose input is this schema (an object type, and
   * only the keywords validate() checks), and the run ends when the model calls it, on its own, with a valid input:
   * RunResult.structured. An invalid call is an error result the model can fix; after `retries` more (default 2),
   * or a second turn that ends without calling it, the run stops with "output_invalid".
   */
  output?: { schema: JSONSchema; retries?: number };
  /** Wall-clock limit per run, in milliseconds: the run is stopped there (stop reason "timeout"). Default none. */
  timeout?: number;
  /**
   * Tell the model its limits: at the start of a run, how many turns (and how much time) it has; and give it one
   * last turn without tools when it reaches them, to say what was done and what remains (on the last allowed turn,
   * or once 90% of the timeout has passed). For runs nobody watches; default false.
   */
  limitNotices?: boolean;
  /** Max output tokens per model turn. Default 64000. */
  maxTokens?: number;
  /** Gate for write/exec tools. A function, or "ask" (approval_request events). Default: allow all. */
  canUseTool?: CanUseTool | "ask";
  /**
   * Who answers a tool's questions (ToolContext.ask): a function that answers, or returns "client" to emit a
   * question_request and wait for an `answer` input. Without it, asking fails: nobody can answer.
   */
  askUser?: AskUser;
  /** A log to resume from (agent.log of an earlier agent). */
  log?: LogEvent[];
  /** Replay a recorded log: model responses come from it; tool results too unless tools: "execute". */
  replay?: { log: LogEvent[]; tools?: "replay" | "execute" };
  /**
   * Lifecycle hooks (see hooks.ts): they may refuse a prompt or a tool call, rewrite a call's input, ask for
   * approval or add context; never approve. Inherited by fork() and by sub-agents run through asTool().
   */
  hooks?: Hook[];
  /**
   * Instruction files (see agentsMd()): loaded at the first run into the tail of the system prompt, where they
   * stay for the conversation; edits found at a later run go in as notices. Inherited by fork(), which loads
   * for its own executor. Default: none.
   */
  instructions?: InstructionLoader;
  /**
   * Skills the model may load (see Skill). Their names and descriptions are listed once at the end of the system
   * prompt, and a `skill` tool is added when one can be loaded by the model. setSkills() changes the set later.
   * Inherited by fork(). Default: none.
   */
  skills?: Skill[];
  /** The listing's budget, in tokens. Default 2,000 (8,000 characters); apps pass 2% of the window, 2,000 to 5,000. */
  skillBudgetTokens?: number;
  /**
   * Tools the model can call without their schemas in each request (an MCP server's, mostly). Adds `tool_search`
   * and `tool_call`; their names are listed at the end of the system prompt at the first run, and later changes
   * go in as notices. A tool_call is checked, hooked, approved and logged as a call of the tool it names.
   * Inherited by fork(). Default: none.
   */
  deferred?: DeferredTools;
  /**
   * How deep sub-agents may nest: an agent at this depth gets no tool that starts one (asTool() tools), and
   * calling one is refused. Default 1: the top-level agent's sub-agents can't start their own. Set on the top level.
   */
  maxDepth?: number;
  /** Sub-agents of the top-level agent running at once; more wait for a slot. Default 4. Set on the top level. */
  maxConcurrent?: number;
  /** A sub-agent's answer longer than this is cut to its end, with a marker. Default 32,000 characters. */
  maxResultChars?: number;
  /**
   * Work that goes on beside this agent's turns (see Background). When the model ends its turn, the run waits for
   * its next report, or a steer, instead of ending; Stop hooks fire once nothing is going on. A run that ends for
   * another reason (an interrupt, a limit, a failure, a valid `output`) stops the work first.
   * Top-level runs only. continueWith() keeps it and fork() does not, so a side agent (a reviewer) never takes the
   * reports. A replay does not ask it, and ends where the log's run first waited: a further
   * prompt on it would get the turns that run made after waiting, so replay such a log one run at a time. Default: none.
   */
  background?: Background;
  /** Consecutive Stop-hook blocks per run before the run ends anyway. Default 8. */
  stopHookCap?: number;
  /** Stream summarized thinking as `thinking` events. Default true. */
  showThinking?: boolean;
  /** On a safety refusal, let the API retry on a fallback model. Default true. */
  fallbacks?: boolean;
  /**
   * For Anthropic-compatible endpoints: send only standard Messages fields. Leaves out thinking,
   * output_config (effort), cache_control, betas, fallbacks and eager_input_streaming. Default false.
   */
  compat?: boolean;
  /**
   * Compaction (see CompactionOptions): a request too large for the context window is compacted once and sent
   * again, and compact() summarizes on request. With `contextWindow` set, each request's output cap is clamped to
   * fit. Inherited by fork(). `false`: none; a request that does not fit fails the run. Default: on, window unknown.
   */
  compaction?: CompactionOptions | false;
  /** The model API. Default: an AnthropicProvider (with `client` and `compat`, if given). */
  provider?: Provider;
  /** Shortcut for `provider: new AnthropicProvider({ client })`. */
  client?: AnthropicProviderOptions["client"];
}

export interface StreamOptions {
  signal?: AbortSignal;
  /** Event path of this run. Set by asTool() for nested agents. With one, its calls have ids like `#2#call_1_0` outside the log. */
  path?: string;
  /**
   * Awaited each time tools are about to run, with those that will: once for tools that run together, and for each one of
   * those that run in turn. Every call of the model's answer has been checked by then, and what needs an approval has it.
   * The log holds the calls and the approvals, and the results so far, so an app can save it before anything (more) is
   * changed. An interrupt or the timeout ends the wait, and none of the rest runs; when it throws, none of the rest runs
   * either, and the run fails with that error. Not for a sub-agent's tools, nor for results that a replay has.
   */
  beforeTools?(tools: readonly Tool[]): void | Promise<void>;
}
