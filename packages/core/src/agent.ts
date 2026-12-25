// The Pure Agent kernel: one loop. Sample a model turn, run its tool calls, record everything, repeat.
// Inputs (steer / approve / interrupt) are applied at turn boundaries. No UI, no global state.
import { randomUUID } from "node:crypto";
import {
  AnthropicProvider,
  ContextOverflowError,
  DEFAULT_MODEL,
  estimateMessages,
  estimateTokens,
  isContextOverflow,
  type AnthropicProviderOptions,
  type JSONSchema,
  type ModelEvent,
  type ModelRequest,
  type Provider,
  type ToolUseBlock,
} from "@pure-agent/ai";
import {
  checkSummary,
  cutPoint,
  epochContent,
  eventTokens,
  FALLBACK_SYSTEM,
  keepFor,
  lastEpoch,
  outputCap,
  quotePrompts,
  reserveFor,
  skillBodies,
  summaryPrompt,
  transcript,
  type CompactionOptions,
  type CompactionRecord,
  type CompactionTrigger,
  type ContextUsage,
} from "./compaction.js";
import type { Background } from "./background.js";
import { Channel } from "./channel.js";
import {
  checkHooks,
  dispatch,
  HOOK_LIMITS,
  outcomeOf,
  type DispatchOptions,
  type Hook,
  type HookInput,
  type HookOutcome,
  type HookRecord,
} from "./hooks.js";
import { diffCatalog, formatCatalog, toolCallTool, toolSearchTool, type CatalogRecord, type DeferredEntry, type DeferredTools } from "./deferred.js";
import { LocalExecutor } from "./local.js";
import { diffInstructions, renderInstructions, type InstructionFile, type InstructionLoader, type InstructionsRecord } from "./instructions.js";
import { apply, fold, outputText } from "./log.js";
import { pause, TurnRetries } from "./retry.js";
import { formatSkills, skillBudgetChars, skillsChange, skillTool, type Skill } from "./skills.js";
import { coreTools } from "./tools/index.js";
import {
  ToolError,
  type AgentEvent,
  type CanUseTool,
  type Answer,
  type AskUser,
  type AsideResult,
  type Content,
  type Effort,
  type Envelope,
  type Executor,
  type Input,
  type LogEvent,
  type Message,
  type ModelMessage,
  type Permission,
  type Question,
  type Run,
  type RunResult,
  type StopReason,
  type Tool,
  type ToolContext,
  type ToolOutput,
  type Usage,
} from "./types.js";
import { checkSchema, validate } from "./validate.js";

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
  /** Max model turns per run. Default 100. */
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
  /** Event path of this run. Set by asTool() for nested agents. */
  path?: string;
}

export function defaultSystemPrompt(exec: Executor): string {
  return [
    "You are a coding agent. You work through tools.",
    `Working directory: ${exec.cwd}`,
    `Platform: ${exec.platform === "win32" ? "Windows" : "POSIX"}; shell: ${exec.shell}`,
    "Be concise.",
    'A <notice source="..."> block in a user message is context from this environment (the user\'s hooks, changed instruction files), not something the user typed.',
  ].join("\n");
}

const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

type Notice = { content: string; source?: string };
const SOURCE = /^[A-Za-z0-9][\w.-]*$/;

function checkNotice(n: Notice): Notice {
  if (typeof n.content !== "string" || !n.content.trim()) throw new TypeError("A notice needs non-empty text.");
  if (n.source !== undefined && (typeof n.source !== "string" || !SOURCE.test(n.source)))
    throw new TypeError(`Invalid notice source: ${JSON.stringify(n.source)} (letters, digits, "_", "-", ".").`);
  return n.source === undefined ? { content: n.content } : { content: n.content, source: n.source };
}

/** A tool's output as logged: text, or text and image blocks. Anything else is the tool's bug. */
function checkOutput(out: ToolOutput): ToolOutput {
  if (typeof out === "string") return out;
  if (!Array.isArray(out) || !out.every((b) => b?.type === "text" || b?.type === "image"))
    throw new Error("the tool returned something other than text or text and image blocks");
  return out.length ? out : "";
}

type Gate = CanUseTool | "ask";
/**
 * The gates of the agents above a tool call, outermost first, so a sub-agent run by asTool()
 * applies them too. Carried on the ToolContext under a private key (it survives `{ ...ctx }`), and
 * also recorded against the context's attach and emit functions, for a wrapper that rebuilds the
 * context field by field and passes at least one of them on unchanged.
 */
const GATES = Symbol("pure-agent.gates");
/** The hooks of the agents above a tool call, outermost first: carried like the gates. */
const HOOKS = Symbol("pure-agent.hooks");
/** Where a tool call sits in a tree of agents: carried like the gates. */
const SPAWN = Symbol("pure-agent.spawn");
interface SpawnScope {
  depth: number;
  maxDepth: number;
  limiter: Limiter;
  report(child: NonNullable<RunResult["children"]>[number]): void;
}
type GatedContext = ToolContext & { [GATES]?: readonly Gate[]; [HOOKS]?: readonly Hook[]; [SPAWN]?: SpawnScope };
const scopeOf = new WeakMap<object, SpawnScope>();

/** Add the tokens an event records (a model response, a compaction) to `into`. */
function spentBy(e: AgentEvent, into: Usage): void {
  const u =
    e.type === "model_response"
      ? {
          inputTokens: e.message.usage.input_tokens,
          outputTokens: e.message.usage.output_tokens,
          cacheReadTokens: e.message.usage.cache_read_input_tokens ?? 0,
          cacheWriteTokens: e.message.usage.cache_creation_input_tokens ?? 0,
        }
      : e.type === "compaction"
        ? e.usage
        : undefined;
  if (u) for (const k of Object.keys(into) as (keyof Usage)[]) into[k] += u[k];
}

/** At most `max` holders at once; the rest wait in order. */
class Limiter {
  private live = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(private readonly max: number) {}
  async acquire(signal: AbortSignal): Promise<() => void> {
    if (this.live >= this.max)
      await new Promise<void>((resolve, reject) => {
        const go = () => {
          signal.removeEventListener("abort", stop);
          resolve();
        };
        const stop = () => {
          this.waiting.splice(this.waiting.indexOf(go), 1);
          reject(new ToolError("Cancelled: the user interrupted."));
        };
        this.waiting.push(go);
        signal.addEventListener("abort", stop, { once: true });
      });
    else this.live++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.waiting.shift();
      if (next) next();
      else this.live--;
    };
  }
}

const limit = (v: number | undefined, fallback: number, min: number) =>
  v !== undefined && Number.isFinite(v) && v >= min ? Math.floor(v) : fallback;
const nestingError = (depth: number, max: number) =>
  `Nesting limit reached (depth ${depth} of ${max}): a sub-agent can't start another. Do this task with your own tools.`;
const gatesOf = new WeakMap<object, readonly Gate[]>();
const hooksOf = new WeakMap<object, readonly Hook[]>();
const callerHooks = (ctx: ToolContext): readonly Hook[] => (ctx as GatedContext)[HOOKS] ?? hooksOf.get(ctx.attach) ?? hooksOf.get(ctx.emit) ?? [];
/*
 * `?? []`: no caller gates found. That is right for a top-level call, but it is also what a wrapper
 * gets if it rebuilds the context and replaces both `attach` and `emit`: the caller's gates are then
 * lost and the sub-agent runs under its own gate only. This is a known, documented gap.
 * Separately, a copied tool (`{ ...tool }`) evaluates asTool()'s `permission` getter once, so the
 * copy keeps that permission even if tools are added to the agent later.
 */
const callerGates = (ctx: ToolContext): readonly Gate[] => (ctx as GatedContext)[GATES] ?? gatesOf.get(ctx.attach) ?? gatesOf.get(ctx.emit) ?? [];

/** The highest permission among `tools`; a missing or unknown permission counts as "exec". */
function highest(tools: readonly Tool[]): Permission {
  let max: Permission = "read";
  for (const t of tools) {
    if (t.permission === "write") max = "write";
    else if (t.permission !== "read") return "exec";
  }
  return max;
}

type ReplayAnchor = { type: "user" | "model_response"; ordinal: number };
type ReplayGroup = { event: LogEvent; anchor: ReplayAnchor | undefined }[];
type ToolResult = Extract<LogEvent, { type: "tool_result" }>;
type ReplayTurn = {
  message: ModelMessage;
  results: Map<string, ToolResult[]>;
  hooks: Map<string, HookRecord[]>;
};

function isToolHook(event: HookRecord["event"]): boolean {
  return event === "PreToolUse" || event === "PostToolUse" || event === "PostToolUseFailure";
}

interface Runtime {
  path: string;
  /** Run by asTool() for a caller: no session or prompt hooks. */
  nested: boolean;
  signal: AbortSignal;
  emit(event: AgentEvent): void;
  forward(env: Envelope): void;
  steers: Content[];
  /** Ends the wait for background work, when a steer comes in. */
  wake?: () => void;
  approvals: Map<string, (decision: { allow: boolean; reason?: string }) => void>;
  /** Questions waiting for an `answer` input: how many were asked, and where the answer goes. */
  questions: Map<string, { count: number; resolve: (answer: Answer) => void }>;
  children: Set<(input: Input) => void>;
  /** 0 for the top level; and the tree's limits (see AgentOptions.maxDepth). */
  depth: number;
  maxDepth: number;
  limiter: Limiter;
  /** Sub-agents this run started, for its result. */
  childRuns: NonNullable<RunResult["children"]>;
  /** The run's timeout went off (it aborted the signal). */
  timedOut?: boolean;
  /** Calls the permission check denied in this run, for its result. */
  denied: { id: string; name: string }[];
}

/**
 * An answer as given: one list of strings per question, or else a dismissal. A malformed answer counts as a
 * dismissal, as only a literal `true` approves.
 */
function checkAnswer(a: unknown, count: number): Answer {
  const r = (a ?? {}) as { answers?: unknown; reason?: unknown };
  const ok =
    Array.isArray(r.answers) && r.answers.length === count && r.answers.every((x) => Array.isArray(x) && x.every((v) => typeof v === "string"));
  if (ok) return { answers: structuredClone(r.answers as string[][]) };
  return typeof r.reason === "string" && r.reason ? { dismissed: true, reason: r.reason } : { dismissed: true };
}

/** The result an aside() gives a call of the main run that has none yet. */
const ASIDE_PENDING = "No result yet: this call is still running or waiting for approval in the main conversation.";

/** How long a run that ends waits for its background work to stop. */
const BACKGROUND_STOP_MS = 10_000;

/** The tool a run with `output` ends with. */
function structuredOutputTool(schema: JSONSchema, accept: (value: unknown) => void): Tool {
  return {
    name: STRUCTURED_OUTPUT,
    description:
      "Return the final answer of the task in the required shape. Call it once, on its own, when the work is done; the task ends when the input is valid.",
    permission: "read",
    inputSchema: schema,
    run: async (input) => (accept(input), "Accepted."),
  };
}
const STRUCTURED_OUTPUT = "structured_output";

/** "90 seconds", "30 minutes", "2 hours". */
function spell(ms: number): string {
  const [n, unit] = ms % 3_600_000 === 0 ? [ms / 3_600_000, "hour"] : ms % 60_000 === 0 ? [ms / 60_000, "minute"] : [Math.round(ms / 1000), "second"];
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}

/** The error that ends a run when a request still does not fit after compacting: the API's words, then why. */
function tooLong(err: ContextOverflowError, why: string): ContextOverflowError {
  const said = err.message.startsWith(`${err.provider}: `) ? err.message.slice(err.provider.length + 2) : err.message;
  return new ContextOverflowError(err.provider, `${said} (${why})`, { status: err.status, code: err.code, tokens: err.tokens, limit: err.limit });
}

/** A request's size in tokens, and the part of it that is an estimate (all of it when not given). */
type Size = { tokens: number; estimated?: number };

export class Agent {
  readonly name: string;
  readonly model: string;
  readonly tools: readonly Tool[];
  readonly executor: Executor;
  private readonly options: AgentOptions;
  readonly provider: Provider;
  private readonly toolMap: Map<string, Tool>;
  private readonly baseSystem: string;
  /** The system prompt: the base, plus the conversation's instruction snapshot once there is one. */
  private system: string;
  /** The tail parts of the system prompt: the instruction snapshot, then the skills listing. */
  private instructionsTail = "";
  /** The skills listing in the system prompt: rendered at the start, and again for each epoch. */
  private skillListing: string;
  private readonly firstListing: string;
  private readonly skillBudget: number;
  private skillSet: Skill[];
  /** Instruction files in effect: the snapshot, with later changes applied. */
  private readonly instructionFiles = new Map<string, InstructionFile>();
  private instructionsStarted = false;
  /** Recorded instruction events to apply instead of loading (replay), by the number of prompts before them. */
  private readonly replayInstructions = new Map<number, InstructionsRecord>();
  /** The deferred-tools catalog in the system prompt, and the entries in effect (the catalog plus changes). */
  private catalogTail = "";
  private readonly catalogEntries = new Map<string, DeferredEntry>();
  private catalogStarted = false;
  /** Recorded catalog events to apply instead of listing (replay), by "<prompts>:<model turns>" before them. */
  private readonly replayCatalog = new Map<string, CatalogRecord>();
  private readonly entries: LogEvent[];
  private readonly messages: Message[];
  private turnOffset = 0;
  private readonly replayTurns: ReplayTurn[] = [];
  private replayTurn?: ReplayTurn;
  /** Notices waiting for the next model turn (see notice()). */
  private readonly notices: Notice[] = [];
  /** Gates of the callers when this agent runs as a tool (set by asTool() on its fresh fork). */
  private callerGates: readonly Gate[] = [];
  /** Hooks of the callers, likewise. */
  private callerHooks: readonly Hook[] = [];
  /** Set by asTool() on the worker: its depth, and the limits of the tree it runs in. */
  private parentScope?: { depth: number; maxDepth: number; limiter: Limiter };
  /** Recorded hook effects to apply instead of running hooks, by "<event>|<id>" (replay). */
  private readonly replayHooks = new Map<string, HookRecord[]>();
  /** Recorded compactions, with the hook and instruction events around them, by "<prompts>:<model turns>" (replay). */
  private readonly replayCompactions = new Map<string, ReplayGroup>();
  /** Estimated tokens of the tool definitions (they never change). */
  private toolTokens?: number;
  /** contextUsage() for a log length (it is asked for at every frame of a TUI). */
  private usageMemo?: { key: string; value: ContextUsage; estimated: number };
  /** Automatic compactions that failed in a row; at 3 they stop until a manual or overflow one succeeds. */
  private autoFailures = 0;
  /** Model turns at the last automatic compaction, and how many in a row came within 3 turns of the one before. */
  private lastAuto?: number;
  private rapidAutos = 0;
  /** Whether SessionStart has fired (and SessionEnd is due), and whether the log came from an earlier session. */
  private started = false;
  private resumed: boolean;
  private running = false;
  /** The structured_output input the tool accepted in this run. */
  private accepted?: { value: unknown };

  constructor(options: AgentOptions = {}) {
    this.options = options.cacheKey ? options : { ...options, cacheKey: randomUUID() };
    options = this.options;
    this.name = options.name ?? "agent";
    this.model = options.model ?? DEFAULT_MODEL;
    this.skillSet = [...(options.skills ?? [])];
    this.skillBudget = options.skillBudgetTokens ? 4 * options.skillBudgetTokens : skillBudgetChars();
    const listing = formatSkills(this.skillSet, this.skillBudget);
    this.skillListing = this.firstListing = listing.text;
    let tools = options.tools ?? coreTools;
    if (listing.text && !tools.some((t) => t.name === "skill")) tools = [...tools, skillTool(() => this.skillSet)];
    if (options.deferred && !tools.some((t) => t.name === "tool_search" || t.name === "tool_call")) {
      const deferred = () => this.options.deferred;
      tools = [...tools, toolSearchTool(deferred), toolCallTool(deferred)];
    }
    if (options.output) {
      const bad = checkSchema(options.output.schema, "output schema");
      if (bad) throw new TypeError(bad);
      if (options.output.schema.type !== "object") throw new TypeError('The output schema must be of type "object".');
      tools = [...tools, structuredOutputTool(options.output.schema, (v) => (this.accepted = { value: v }))];
    }
    this.tools = tools;
    this.toolMap = new Map(this.tools.map((t) => [t.name, t]));
    if (this.toolMap.size !== this.tools.length) throw new Error("Tool names must be unique");
    this.executor = options.executor ?? new LocalExecutor(options.cwd);
    this.provider = options.provider ?? new AnthropicProvider({ client: options.client, compat: options.compat });
    this.baseSystem = options.system ?? defaultSystemPrompt(this.executor);
    this.system = this.composeSystem();
    checkHooks(options.hooks ?? []);
    this.entries = structuredClone(options.log ?? []);
    this.resumed = this.entries.length > 0;
    for (const e of this.entries) {
      if (e.type === "instructions") this.trackInstructions(e);
      if (e.type === "catalog") this.trackCatalog(e);
      if (e.type === "compaction" && e.ok) this.skillListing = e.skills;
    }
    this.system = this.composeSystem();
    this.messages = fold(this.entries);
    const replay = options.replay?.log ?? [];
    let prompts = 0;
    let turns = 0;
    const anchors = new Map<number, ReplayAnchor>();
    let group: ReplayGroup | undefined;
    let currentTurn: ReplayTurn | undefined;
    for (const [index, e] of replay.entries()) {
      // A compaction is replayed as a whole: its hooks, the record, the epoch's instructions and SessionStart.
      if (
        e.type === "compaction" ||
        (e.type === "hook" && !isToolHook(e.event) && e.id.startsWith("compact:")) ||
        (e.type === "instructions" && e.reason === "compact")
      ) {
        if (!group) this.replayCompactions.set(`${prompts}:${turns}`, (group = []));
        const anchor = e.type === "compaction" && e.ok ? anchors.get(e.firstKept) : undefined;
        group.push({ event: structuredClone(e), anchor });
        continue;
      }
      group = undefined;
      if (e.type === "user") {
        anchors.set(index, { type: e.type, ordinal: prompts++ });
        currentTurn = undefined;
      }
      if (e.type === "model_response") {
        anchors.set(index, { type: e.type, ordinal: turns++ });
        currentTurn = { message: structuredClone(e.message), results: new Map(), hooks: new Map() };
        this.replayTurns.push(currentTurn);
      }
      if (e.type === "tool_result" && currentTurn && options.replay?.tools !== "execute") {
        const results = currentTurn.results;
        results.set(e.id, [...(results.get(e.id) ?? []), structuredClone(e)]);
      }
      if (e.type === "instructions") this.replayInstructions.set(prompts, e);
      if (e.type === "catalog") this.replayCatalog.set(`${prompts}:${turns}`, e);
      if (e.type !== "hook") continue;
      const key = `${e.event}|${e.id}`;
      const hooks = currentTurn && isToolHook(e.event) ? currentTurn.hooks : this.replayHooks;
      hooks.set(key, [...(hooks.get(key) ?? []), structuredClone(e)]);
    }
  }

  /** The append-only log of everything that happened (JSON-serializable). */
  get log(): LogEvent[] {
    return structuredClone(this.entries);
  }

  /** The conversation as the model sees it: fold(log). */
  get history(): Message[] {
    return structuredClone(this.messages);
  }

  /** Clear the log (and with it the conversation). */
  reset(): void {
    if (this.running) throw new Error("Cannot reset a running agent.");
    this.entries.length = 0;
    this.turnOffset = 0;
    this.replayTurn = undefined;
    this.messages.length = 0;
    this.notices.length = 0;
    this.started = false;
    this.resumed = false;
    this.instructionFiles.clear();
    this.instructionsStarted = false;
    this.instructionsTail = "";
    this.catalogEntries.clear();
    this.catalogStarted = false;
    this.catalogTail = "";
    this.skillListing = this.firstListing;
    this.system = this.composeSystem();
  }

  private composeSystem(): string {
    return [this.baseSystem, this.instructionsTail, this.skillListing, this.catalogTail, this.options.appendSystem?.trim()]
      .filter(Boolean)
      .join("\n\n");
  }

  /** Follow the deferred tools in effect; the start catalog sets the end of the system prompt. */
  private trackCatalog(e: CatalogRecord): void {
    if (e.reason === "start") {
      this.catalogEntries.clear();
      this.catalogStarted = true;
      this.catalogTail = formatCatalog(e.entries, e.instructions);
      this.system = this.composeSystem();
    }
    for (const x of e.entries) this.catalogEntries.set(x.name, x);
    for (const n of e.removed ?? []) this.catalogEntries.delete(n);
  }

  /** Before each model turn: the catalog on the first, a change record when the set changed since. */
  private loadCatalog(rt: Runtime): void {
    const deferred = this.options.deferred;
    if (!deferred) return;
    if (this.options.replay) {
      const key = `${this.entries.filter((e) => e.type === "user").length}:${this.entries.filter((e) => e.type === "model_response").length}`;
      const rec = this.replayCatalog.get(key);
      this.replayCatalog.delete(key);
      if (rec) this.record(structuredClone(rec), rt);
      return;
    }
    let entries: DeferredEntry[];
    let instructions: { source: string; text: string }[];
    try {
      entries = deferred.list().map((e) => ({ name: e.name, description: e.description, ...(e.source ? { source: e.source } : {}) }));
      instructions = [...(deferred.instructions?.() ?? [])];
    } catch {
      // A source that fails to list never fails the run: it counts as empty until it lists again.
      if (this.catalogStarted) return;
      entries = [];
      instructions = [];
    }
    if (!this.catalogStarted) return this.record({ type: "catalog", reason: "start", entries, ...(instructions.length ? { instructions } : {}) }, rt);
    const diff = diffCatalog(this.catalogEntries, entries);
    if (diff.entries.length || diff.removed.length)
      this.record({ type: "catalog", reason: "change", entries: diff.entries, ...(diff.removed.length ? { removed: diff.removed } : {}) }, rt);
  }

  /** The skills the model may load now. */
  get skills(): readonly Skill[] {
    return this.skillSet;
  }

  /**
   * Change the skills. The listing in the system prompt stays as it was (the request prefix never changes); what
   * was added, changed or removed reaches the model as a notice before its next turn.
   */
  setSkills(next: Skill[]): void {
    const change = this.tools.some((t) => t.name === "skill") ? skillsChange(this.skillSet, next) : "";
    this.skillSet = [...next];
    if (change) this.notice(change, "skills");
  }

  /** Follow the instruction files in effect; the start snapshot sets the system prompt's tail. */
  private trackInstructions(e: InstructionsRecord): void {
    if (e.reason === "start" || e.reason === "compact") {
      this.instructionFiles.clear();
      this.instructionsStarted = true;
      this.instructionsTail = renderInstructions(e);
      this.system = this.composeSystem();
    }
    for (const f of e.files) this.instructionFiles.set(f.path, f);
    for (const p of e.removed ?? []) this.instructionFiles.delete(p);
  }

  /** At the start of a run: the snapshot on the first, a change record when files were edited since. */
  private async loadInstructions(rt: Runtime): Promise<void> {
    const loader = this.options.instructions;
    if (!loader) return;
    if (this.options.replay) {
      const rec = this.replayInstructions.get(this.entries.filter((e) => e.type === "user").length);
      if (rec) this.record(structuredClone(rec), rt);
      return;
    }
    let now: Awaited<ReturnType<InstructionLoader>>;
    try {
      now = await loader(this.executor, rt.signal);
    } catch (err) {
      // A loader that fails never fails the run.
      if (this.instructionsStarted) return;
      now = { files: [], skipped: [{ path: `(loader: ${err instanceof Error ? err.message : String(err)})`, reason: "unreadable" }] };
    }
    if (!this.instructionsStarted) return this.record({ type: "instructions", reason: "start", files: now.files, skipped: now.skipped }, rt);
    const diff = diffInstructions(this.instructionFiles, now);
    if (diff.files.length || diff.removed.length)
      this.record(
        {
          type: "instructions",
          reason: "change",
          files: diff.files,
          skipped: now.skipped,
          ...(diff.removed.length ? { removed: diff.removed } : {}),
        },
        rt,
      );
  }

  /**
   * End the session: run SessionEnd hooks (1.5 s for all of them) and log what they did. Call it when the
   * conversation is over (the app exits, or starts a new one). Nothing happens while there is no conversation.
   */
  async end(reason = "exit"): Promise<void> {
    if (!this.started && !this.entries.length) return;
    this.started = false;
    if (this.options.replay) return;
    const input: HookInput = { event: "SessionEnd", agent: this.name, cwd: this.executor.cwd, reason };
    const out = await dispatch(this.hooks(), input, new AbortController().signal, { id: "session", budgetMs: HOOK_LIMITS.sessionEnd });
    for (const r of out.records) {
      this.entries.push(r);
      apply(this.messages, structuredClone(r));
    }
  }

  /**
   * Add context for the model before its next turn: a changed instruction file, a hook's message. It is logged
   * as a `notice` event and reaches the model as a text block appended to the last user message, so the system
   * prompt, the tools and every message already sent stay byte-for-byte the same and the prompt cache holds.
   * Callable at any time: during a run it goes with the next turn, otherwise with the next run's first turn.
   * `source` names who added it (letters, digits, "_", "-", ".").
   */
  notice(content: string, source?: string): void {
    this.notices.push(checkNotice({ content, source }));
  }

  /**
   * The same conversation on a new configuration (another model, effort or set of tools), for the next task: a
   * fork with this agent's log, output schema and background work that takes over the notices waiting for the next turn.
   */
  continueWith(overrides: AgentOptions = {}): Agent {
    const next = this.fork({ log: this.entries, output: this.options.output, background: this.options.background, ...overrides });
    next.notices.push(...this.notices.splice(0));
    return next;
  }

  /** A new agent with the same configuration. An empty fork continues the parent's turn numbering. */
  fork(overrides: AgentOptions = {}): Agent {
    // A fork shares the provider unless it brings its own: a provider, a client, or compat for the Anthropic one.
    const own = overrides.client !== undefined || (overrides.compat !== undefined && this.provider instanceof AnthropicProvider);
    const provider = overrides.provider ?? (own ? undefined : this.provider);
    const fork = new Agent({
      ...this.options,
      skills: this.skillSet,
      executor: this.executor,
      log: undefined,
      replay: undefined,
      // A fork answers in text unless it is given its own output schema.
      output: undefined,
      // The work reports to this conversation, not to a new one.
      background: undefined,
      ...overrides,
      provider,
    });
    if (!overrides.log) fork.turnOffset = this.nextTurn() - 1;
    return fork;
  }

  /**
   * Expose this agent as a tool. Each call runs a fresh fork; its events are forwarded into the
   * caller's stream under a nested path. The tool's permission is the highest among this agent's
   * tools (read when asked, so it follows tools added later), so only read-only sub-agents run in
   * parallel, and every write/exec call the fork makes passes the callers' gates as well as its own.
   */
  asTool(opts: { name: string; description: string }): Tool<{ task: string }> {
    let calls = 0;
    const tools = this.tools;
    return {
      name: opts.name,
      description: opts.description,
      get permission() {
        return highest(tools);
      },
      inputSchema: {
        type: "object",
        properties: { task: { type: "string", description: "The complete task, with all the context it needs." } },
        required: ["task"],
      },
      spawns: true,
      run: async ({ task }, ctx) => {
        const scope = (ctx as GatedContext)[SPAWN] ?? scopeOf.get(ctx.attach) ?? scopeOf.get(ctx.emit);
        const depth = (scope?.depth ?? ctx.depth ?? 0) + 1;
        const maxDepth = scope?.maxDepth ?? limit(this.options.maxDepth, 1, 0);
        if (depth > maxDepth) throw new ToolError(nestingError(depth - 1, maxDepth));
        const limiter = scope?.limiter ?? new Limiter(limit(this.options.maxConcurrent, 4, 1));
        // Only the top level's sub-agents take a slot: one waiting on its own child would otherwise hold it forever.
        const release = depth === 1 ? await limiter.acquire(ctx.signal) : () => {};
        const path = `${ctx.agent}/${opts.name}#${++calls}`;
        const event = (e: AgentEvent) => ctx.emit({ seq: 0, agent: path, time: Date.now(), event: e });
        let detach = () => {};
        try {
          const worker = this.fork(depth >= maxDepth ? { tools: this.tools.filter((t) => !t.spawns) } : {});
          worker.callerGates = callerGates(ctx);
          worker.callerHooks = callerHooks(ctx);
          worker.parentScope = { depth, maxDepth, limiter };
          const run = worker.stream(task, { signal: ctx.signal, path });
          detach = ctx.attach((input) => run.send(input));
          event({ type: "subagent_start", path, depth });
          // What the run has used so far, its own sub-agents' included: what a failed run still cost.
          const spent = emptyUsage();
          let r: RunResult;
          try {
            for await (const env of run) {
              spentBy(env.event, spent);
              ctx.emit(env);
            }
            r = await run.result;
          } catch (err) {
            const error = err instanceof Error ? err.message : String(err);
            scope?.report({ path, usage: spent, stopReason: "error", error });
            event({ type: "subagent_end", path, stopReason: "error", usage: spent, error });
            throw err;
          }
          scope?.report({ path, usage: r.usage, stopReason: r.stopReason });
          event({ type: "subagent_end", path, stopReason: r.stopReason, usage: r.usage });
          const max = limit(this.options.maxResultChars, 32_000, 100);
          const fit = (s: string) =>
            s.length <= max ? s : `[cut: the last ${max} of ${s.length} characters; the whole run is under ${path} in the log]\n${s.slice(-max)}`;
          if (r.stopReason !== "end_turn")
            throw new ToolError(
              `The sub-agent stopped before it finished (${r.stopReason}).${r.result ? ` Its last text:\n${fit(r.result)}` : " It returned no text."}`,
            );
          if (r.result) return fit(r.result);
          const calls_ = worker.log.filter((e) => e.type === "tool_result").length;
          return `(The sub-agent returned no text: ${calls_} tool call${calls_ === 1 ? "" : "s"}, stop: end_turn.)`;
        } finally {
          detach();
          release();
        }
      },
    };
  }

  /** Run a task to completion. */
  async run(input: Content, opts: StreamOptions & { onEvent?: (env: Envelope) => void } = {}): Promise<RunResult> {
    const run = this.stream(input, opts);
    for await (const env of run) opts.onEvent?.(env);
    return run.result;
  }

  /** Start a task. Iterate the returned Run for events; send() it inputs; await .result. */
  stream(input: Content, opts: StreamOptions = {}): Run {
    if (this.running) throw new Error("This agent is already running; use fork() for concurrent work.");
    this.running = true;

    const out = new Channel<Envelope>();
    const ctrl = new AbortController();
    const onAbort = () => ctrl.abort();
    if (opts.signal?.aborted) ctrl.abort();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    let seq = 0;
    const path = opts.path ?? this.name;

    const rt: Runtime = {
      path,
      nested: opts.path !== undefined,
      signal: ctrl.signal,
      emit: (event) => out.push({ seq: seq++, agent: path, time: Date.now(), event }),
      forward: (env) => out.push({ ...env, seq: seq++ }),
      steers: [],
      approvals: new Map(),
      questions: new Map(),
      children: new Set(),
      depth: this.parentScope?.depth ?? 0,
      maxDepth: this.parentScope?.maxDepth ?? limit(this.options.maxDepth, 1, 0),
      limiter: this.parentScope?.limiter ?? new Limiter(limit(this.options.maxConcurrent, 4, 1)),
      childRuns: [],
      denied: [],
    };

    const send = (input: Input) => {
      if (input.type === "interrupt") ctrl.abort();
      else if (input.type === "steer") {
        rt.steers.push(input.content);
        rt.wake?.();
      } else if (input.type === "notice") this.notices.push(checkNotice(input));
      else if (input.type === "answer" && rt.questions.has(input.id)) {
        const q = rt.questions.get(input.id)!;
        q.resolve(checkAnswer(input, q.count));
      }
      // Only a literal `true` approves: inputs can come from JSON, where "false" is truthy.
      else if (input.type === "approve" && rt.approvals.has(input.id))
        rt.approvals.get(input.id)!({ allow: input.allow === true, ...(typeof input.reason === "string" ? { reason: input.reason } : {}) });
      else for (const child of rt.children) child(input); // approval for a nested agent
    };

    const timeout = this.options.replay ? undefined : this.options.timeout;
    const timer =
      timeout === undefined
        ? undefined
        : setTimeout(() => {
            rt.timedOut = true;
            ctrl.abort();
          }, timeout);
    const result = this.drive(input, rt)
      .catch(async (err: unknown) => {
        const { aborted } = ctrl.signal; // as it failed: an interrupt while the background stops changes nothing
        await this.stopBackground(rt);
        // An interrupt is not a failure; anything else ends the run's part of the log, as done would. A replay
        // reproduces a log and adds nothing to it.
        if (!aborted && !this.options.replay) {
          const message = err instanceof Error ? err.message : String(err);
          this.record({ type: "failure", message, retryable: (err as { retryable?: boolean }).retryable === true, time: Date.now() }, rt);
        }
        throw err;
      })
      .finally(() => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        this.running = false;
        out.close();
      });
    result.catch(() => {}); // surfaced via run.result; don't crash on an unobserved rejection

    return { send, result, [Symbol.asyncIterator]: () => out[Symbol.asyncIterator]() };
  }

  // -------------------------------------------------------------------------

  private record(ev: LogEvent, rt: Runtime): void {
    if (ev.type === "instructions") this.trackInstructions(ev);
    if (ev.type === "catalog") this.trackCatalog(ev);
    this.entries.push(ev);
    if (ev.type === "compaction" && ev.ok) {
      // A new epoch: its own skills listing, and the conversation rebuilt from the record.
      this.skillListing = ev.skills;
      this.system = this.composeSystem();
      this.messages.splice(0, this.messages.length, ...fold(this.entries));
    } else apply(this.messages, structuredClone(ev));
    rt.emit(ev);
  }

  private async drive(input: Content, rt: Runtime): Promise<RunResult> {
    const usage = emptyUsage();
    const add = (u: Usage) => {
      for (const k of Object.keys(usage) as (keyof Usage)[]) usage[k] += u[k];
    };
    let result = "";
    let turns = 0;
    /** AgentOptions.output: the accepted value, invalid answers so far, and whether a text turn was reminded. */
    const output = this.options.output;
    let structured: { value: unknown } | undefined;
    let invalidOutputs = 0;
    let nudged = false;
    let retries = new TurnRetries();
    /** This model turn was already compacted for an overflow; a second one fails the run. */
    let overflowed = false;
    /** The last response hit the context window: compact before the next request. */
    let compactNext = false;
    /** Automatic compaction paused for this run (refill guard). */
    const refill = { paused: false };
    this.replayCompaction(rt);
    const finish = async (stop: StopReason): Promise<RunResult> => {
      const stopReason = stop === "interrupted" && rt.timedOut ? "timeout" : stop;
      await this.stopBackground(rt);
      const total = { ...usage };
      for (const c of rt.childRuns) for (const k of Object.keys(total) as (keyof Usage)[]) total[k] += c.usage[k];
      const r: RunResult = {
        result,
        stopReason,
        turns,
        usage: total,
        ...(structured ? { structured: structured.value } : {}),
        ...(rt.denied.length ? { denied: [...rt.denied] } : {}),
        ...(rt.childRuns.length ? { children: [...rt.childRuns] } : {}),
      };
      this.record({ type: "done", ...r }, rt);
      return r;
    };

    // Session and prompt hooks: the top-level agent only. A refused prompt never reaches the model or the log.
    const prelude: HookRecord[] = [];
    if (!rt.nested) {
      if (!this.started) {
        this.started = true;
        const source = this.resumed ? "resume" : "startup";
        prelude.push(...(await this.fire({ event: "SessionStart", source }, rt, { id: "session" })).records);
      }
      const id = `prompt:${this.entries.filter((e) => e.type === "user").length}`;
      const submit = await this.fire({ event: "UserPromptSubmit", prompt: input }, rt, { id });
      prelude.push(...submit.records);
      if (submit.block || rt.signal.aborted) {
        for (const r of prelude) this.record(r, rt);
        return finish(rt.signal.aborted ? "interrupted" : "blocked");
      }
    }
    this.record({ type: "user", content: input }, rt);
    await this.loadInstructions(rt);
    for (const r of prelude) this.record(r, rt);
    let stopBlocks = 0;
    const maxTurns = this.options.maxTurns ?? 100;
    const timeout = this.options.replay ? undefined : this.options.timeout;
    const started = Date.now();
    const limits = this.options.limitNotices === true && !rt.nested;
    if (limits) {
      const time = timeout === undefined ? "" : ` and ${spell(timeout)}`;
      const content = `This task may use up to ${maxTurns} model turns${time}. At the limit you get one last turn without tools, to say what was done and what remains.`;
      this.record({ type: "notice", content, source: "limits" }, rt);
    }
    /** The last turn: no tools, then the run ends for this reason. */
    let wrapUp: "max_turns" | "timeout" | undefined;
    /** When the last turn is due for time: waiting for background work ends then. */
    const lastTurnAt = limits && timeout !== undefined ? started + 0.9 * timeout : undefined;
    /** The provider refused tool_choice "none" on the last turn: send it without. */
    let noChoice = false;

    for (;;) {
      if (rt.signal.aborted) return finish("interrupted");
      for (const content of rt.steers.splice(0)) this.record({ type: "user", content, steer: true }, rt);
      if (turns >= (this.options.maxTurns ?? 100)) return finish("max_turns");
      this.loadCatalog(rt);
      const report = this.background(rt)?.take();
      if (report) {
        this.notices.push(checkNotice(report));
        rt.childRuns.push(...(report.children ?? []));
      }
      for (const n of this.notices.splice(0)) this.record({ type: "notice", ...n }, rt);
      this.replayCompaction(rt);
      if (compactNext && this.options.compaction !== false && !this.options.replay) {
        compactNext = false;
        // Fail open: if this does not help, the next request overflows and recovery tries once more.
        const out = await this.compactNow("overflow", rt);
        if (typeof out !== "string" && out.usage) add(out.usage);
        if (rt.signal.aborted) return finish("interrupted");
      }
      if (await this.autoCompact(rt, add, refill)) return finish("interrupted");
      if (limits && !wrapUp && (turns + 1 >= maxTurns || (lastTurnAt !== undefined && Date.now() >= lastTurnAt))) {
        wrapUp = turns + 1 >= maxTurns ? "max_turns" : "timeout";
        const why = wrapUp === "max_turns" ? "the turn limit is reached" : "the time limit is near";
        const content = `This is the last turn: ${why}, and tools are unavailable. Reply with what was done and what remains.`;
        this.record({ type: "notice", content, source: "limits" }, rt);
      }
      turns++;

      let message: ModelMessage;
      try {
        message = await this.sample(rt, wrapUp && !noChoice ? "none" : undefined);
        retries = new TurnRetries();
        overflowed = false;
      } catch (err) {
        if (rt.signal.aborted) return finish("interrupted");
        // An endpoint that does not take tool_choice "none": the last turn goes without it (the notice still says so).
        if (wrapUp && !noChoice && (err as { status?: number }).status === 400 && !isContextOverflow(err)) {
          noChoice = true;
          turns--;
          continue;
        }
        // Too large for the context window: compact once, then send the turn again.
        if (isContextOverflow(err) && this.options.compaction !== false && !this.options.replay) {
          if (overflowed) throw tooLong(err, "it still did not fit after compacting the conversation");
          overflowed = true;
          const out = await this.compactNow("overflow", rt, { overflow: err });
          if (typeof out !== "string" && out.usage) add(out.usage);
          if (rt.signal.aborted) return finish("interrupted");
          if (typeof out === "string") throw tooLong(err, `a PreCompact hook refused to compact: ${out}`);
          if (!out.ok) throw tooLong(err, `compacting failed: ${out.error}`);
          turns--;
          continue;
        }
        const wait = retries.next(err);
        if (wait !== undefined) {
          this.record({ type: "retry", reason: err instanceof Error ? err.message : String(err), time: Date.now() }, rt);
          turns--;
          await pause(wait, rt.signal);
          if (rt.signal.aborted) return finish("interrupted");
          continue;
        }
        throw err;
      }

      const u = message.usage;
      usage.inputTokens += u.input_tokens;
      usage.outputTokens += u.output_tokens;
      usage.cacheReadTokens += u.cache_read_input_tokens ?? 0;
      usage.cacheWriteTokens += u.cache_creation_input_tokens ?? 0;
      for (const block of message.content) {
        const b = block as { type: string; from?: { model?: string }; to?: { model?: string } };
        if (b.type === "fallback") rt.emit({ type: "fallback", from: b.from?.model ?? "?", to: b.to?.model ?? "?" });
      }

      this.record({ type: "model_response", message }, rt);
      if (message.stop_reason === "refusal") return finish("refusal");
      const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      if (text) result = text;
      if (message.stop_reason === "pause_turn") continue;

      const calls = message.content.filter((b): b is ToolUseBlock => b.type === "tool_use");
      if (wrapUp) {
        // The last turn: a call made anyway is answered, never run, so the log stays whole.
        const why = wrapUp === "max_turns" ? "the turn limit was reached" : "the time limit was reached";
        for (const c of calls) this.record({ type: "tool_result", id: c.id, name: c.name, output: `Not run: ${why}.`, isError: true }, rt);
        return finish(wrapUp);
      }
      // With an output schema: the run ends with a valid structured_output call, made on its own.
      const asked = output ? calls.filter((c) => c.name === STRUCTURED_OUTPUT) : [];
      let run = calls;
      if (asked.length && calls.length > 1) {
        const why = "Call structured_output on its own, in a turn of its own, once the other tools are done.";
        for (const c of asked) {
          this.record({ type: "tool_result", id: c.id, name: c.name, output: why, isError: true }, rt);
          this.consumeReplayResult(c.id, c.name, why);
        }
        run = calls.filter((c) => c.name !== STRUCTURED_OUTPUT);
        invalidOutputs++;
      }
      if (output && calls.length === 0 && !rt.steers.length && message.stop_reason !== "max_tokens") {
        if (await this.waitForBackground(rt, lastTurnAt)) continue;
        if (rt.signal.aborted) return finish("interrupted");
        if (nudged) return finish("output_invalid");
        nudged = true;
        this.record({ type: "notice", content: "Return your answer by calling `structured_output`.", source: "output" }, rt);
        continue;
      }
      // Cut off by the output cap or by the context window: the last tool call may be cut too.
      const cutOff = message.stop_reason === "max_tokens" || message.stop_reason === "model_context_window_exceeded";
      if (message.stop_reason === "model_context_window_exceeded") compactNext = true;
      if (calls.length === 0) {
        if (rt.steers.length && !rt.signal.aborted) continue; // the user added something; keep going
        if (cutOff) return finish("max_tokens");
        if (await this.waitForBackground(rt, lastTurnAt)) continue;
        if (rt.signal.aborted) return finish("interrupted");
        const stop = await this.fire({ event: "Stop", stopHookActive: stopBlocks > 0, lastMessage: text }, rt, { id: message.id });
        const cap = this.options.stopHookCap ?? HOOK_LIMITS.stopBlocks;
        if (stop.block && stopBlocks >= cap) {
          // Kept going `cap` times in a row: end anyway, and say so in the log.
          const why = `Stop hooks kept the run going ${cap} times in a row; it ends here.`;
          for (const r of stop.records) this.record(r.block ? { ...r, block: undefined, failed: why } : r, rt);
          return finish("end_turn");
        }
        for (const r of stop.records) this.record(r, rt);
        if (rt.signal.aborted) return finish("interrupted");
        if (!stop.block) return finish("end_turn");
        stopBlocks++;
        continue;
      }
      // Every call has its result; a hook that asked to stop ends the run here, before the next request.
      this.accepted = undefined;
      if (await this.runTools(run, cutOff, rt)) return finish(rt.signal.aborted ? "interrupted" : "blocked");
      if (asked.length && run === calls) {
        const res = [...this.entries].reverse().find((e) => e.type === "tool_result" && e.id === asked[0]!.id);
        if (res && res.type === "tool_result" && !res.isError) {
          structured = this.accepted ?? { value: asked[0]!.input };
          return finish("end_turn");
        }
        invalidOutputs++;
      }
      if (output && invalidOutputs > (output.retries ?? 2)) return finish("output_invalid");
    }
  }

  /** The background work this run answers for: the top level's, and none in a replay. */
  private background(rt: Runtime): Background | undefined {
    return rt.nested || this.options.replay ? undefined : this.options.background;
  }

  /** The model ended its turn: wait for a report, a steer, or the time `until`. False: there is nothing to go on with. */
  private async waitForBackground(rt: Runtime, until?: number): Promise<boolean> {
    const background = this.background(rt);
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
   * the next run, also when that is in a resumed conversation.
   * The run has its outcome by now, so nothing here may change it: not an error, nor work that does not stop.
   */
  private async stopBackground(rt: Runtime): Promise<void> {
    const background = this.background(rt);
    if (!background) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, BACKGROUND_STOP_MS);
    });
    try {
      await Promise.race([background.stop(), late]).catch(() => {});
      const report = background.take();
      if (!report) return;
      rt.childRuns.push(...(report.children ?? []));
      this.record({ type: "notice", ...checkNotice(report) }, rt);
    } catch {
      // A report that is no notice (blank, say) has nothing for the model.
    } finally {
      clearTimeout(timer);
    }
  }

  /** One model turn: from the replay log if there is one, otherwise streamed from the API. */
  private async sample(rt: Runtime, toolChoice?: "none"): Promise<ModelMessage> {
    this.replayTurn = this.replayTurns.shift();
    if (this.replayTurn) {
      for (const b of this.replayTurn.message.content) if (b.type === "text") rt.emit({ type: "text", delta: b.text });
      return structuredClone(this.replayTurn.message);
    }
    const req = this.request(this.messages, this.size());
    // The provider's own retries go into the log too: they say why a turn took long.
    const emit = (e: ModelEvent) => (e.type === "retry" ? this.record({ type: "retry", reason: e.reason, time: Date.now() }, rt) : rt.emit(e));
    return this.provider.sample(toolChoice ? { ...req, toolChoice } : req, { signal: rt.signal, emit });
  }

  private nextTurn(): number {
    let turns = BigInt(this.turnOffset);
    let maxCallTurn = 0n;
    const track = (id: string) => {
      const match = /^call_(\d+)_\d+$/.exec(id);
      if (!match) return;
      const turn = BigInt(match[1]);
      if (turn > maxCallTurn) maxCallTurn = turn;
    };
    for (const e of this.entries) {
      if (e.type === "model_response") {
        turns++;
        for (const b of e.message.content) if (b.type === "tool_use") track(b.id);
      } else if (e.type === "tool_result") track(e.id);
    }
    const next = (turns > maxCallTurn ? turns : maxCallTurn) + 1n;
    if (next > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Tool call turn counter exceeded MAX_SAFE_INTEGER");
    return Number(next);
  }

  /**
   * The system prompt and the tools are the same in every request of this agent; the messages only grow. So each
   * request starts with the previous one, byte for byte, and the provider's prompt cache keeps hitting. Anything
   * that changes mid-session reaches the model as a notice, never as an edit to what was already sent.
   */
  private request(messages: Message[], size?: Size): ModelRequest {
    const maxTokens = this.options.maxTokens ?? 64000;
    const window = this.window();
    const cap = (s: Size) => outputCap(maxTokens, window!, s.tokens, s.estimated);
    return {
      model: this.model,
      system: this.system,
      messages,
      turn: this.nextTurn(),
      tools: this.tools,
      // With a known window, the output cap leaves room for the input, so a long conversation is not refused for it.
      // Given the size contextUsage() counts, the reserve that compaction keeps is left for the reply.
      maxTokens: window ? cap(size ?? { tokens: this.estimate(this.system, messages) }) : maxTokens,
      effort: this.options.effort ?? ("high" as Effort),
      cacheKey: this.options.cacheKey,
      showThinking: this.options.showThinking !== false,
      fallbacks: this.options.fallbacks !== false,
    };
  }

  /** The compaction settings, unless compaction is off. */
  private compaction(): CompactionOptions | undefined {
    const c = this.options.compaction;
    return c === false ? undefined : (c ?? {});
  }

  /** The model's input window, when known. */
  private window(): number | undefined {
    const w = this.compaction()?.contextWindow;
    return typeof w === "function" ? w() : w;
  }

  /** Estimated tokens of a request with this system prompt and these messages, tools included. */
  private estimate(system: string, messages: readonly Message[]): number {
    this.toolTokens ??= estimateTokens(
      JSON.stringify(this.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }))),
    );
    return estimateTokens(system) + estimateMessages(messages) + this.toolTokens;
  }

  /**
   * How full the conversation is: the input tokens the last response of this epoch reported, plus an estimate of
   * everything after it (that response included); before the first response of an epoch, an estimate of the
   * whole request. Output tokens are not counted: they hold reasoning that is never sent again.
   */
  contextUsage(): ContextUsage {
    return { ...this.measure().value };
  }

  /** The next request's size as contextUsage() counts it, and how much of that is an estimate. */
  private size(): Required<Size> {
    const m = this.measure();
    return { tokens: m.value.tokens, estimated: m.estimated };
  }

  private measure(): { value: ContextUsage; estimated: number } {
    const window = this.window();
    const key = `${this.entries.length}:${this.system.length}:${window}`;
    if (this.usageMemo?.key === key) return this.usageMemo;
    const log = this.entries;
    const from = lastEpoch(log) + 1;
    let last = -1;
    for (let i = log.length - 1; i >= from && last < 0; i--) {
      const e = log[i]!;
      if (e.type === "model_response" && e.message.stop_reason !== "refusal") last = i;
    }
    let tokens: number;
    let estimated: number;
    if (last < 0) tokens = estimated = this.estimate(this.system, this.messages);
    else {
      const u = (log[last] as Extract<LogEvent, { type: "model_response" }>).message.usage;
      estimated = 0;
      for (let i = last; i < log.length; i++) estimated += eventTokens(log[i]!);
      tokens = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + estimated;
    }
    const reserve = window ? (this.compaction()?.reserveTokens ?? reserveFor(window)) : undefined;
    const value: ContextUsage = {
      tokens,
      estimated: last < 0,
      ...(window ? { window, threshold: Math.max(0, window - reserve!) } : {}),
    };
    this.usageMemo = { key, value, estimated };
    return this.usageMemo;
  }

  /**
   * Before a request: compact when the conversation is past the threshold. Fails open (the request goes as it
   * is); three failures in a row stop it until a manual or overflow compaction succeeds, and three compactions
   * within three model turns of each other stop it for the run. True when the run was interrupted meanwhile.
   */
  private async autoCompact(rt: Runtime, add: (u: Usage) => void, refill: { paused: boolean }): Promise<boolean> {
    const c = this.compaction();
    if (!c || c.auto === false || this.options.replay || refill.paused || this.autoFailures >= 3) return false;
    const log = this.entries;
    // Not twice without a response in between: the new epoch has not been measured yet.
    const epoch = lastEpoch(log);
    if (epoch >= 0 && !log.slice(epoch + 1).some((e) => e.type === "model_response")) return false;
    const usage = this.contextUsage();
    if (usage.threshold === undefined || usage.tokens <= usage.threshold) return false;
    const out = await this.compactNow("auto", rt, { landing: Math.floor(0.8 * usage.threshold) });
    if (typeof out !== "string" && out.usage) add(out.usage);
    if (rt.signal.aborted) return true;
    if (typeof out === "string" || !out.ok) {
      if (++this.autoFailures === 3) rt.emit({ type: "compaction_paused", reason: "breaker" });
      return false;
    }
    const turns = log.filter((e) => e.type === "model_response").length;
    this.rapidAutos = this.lastAuto !== undefined && turns - this.lastAuto < 3 ? this.rapidAutos + 1 : 0;
    this.lastAuto = turns;
    if (this.rapidAutos >= 3) {
      this.rapidAutos = 0;
      refill.paused = true;
      rt.emit({ type: "compaction_paused", reason: "refill" });
    }
    return false;
  }

  /** Approvals and notices can differ on replay. Locate the same prompt or model turn by its ordinal. */
  private replayCut(anchor: ReplayAnchor | undefined, firstKept: number): number {
    if (!anchor) throw new Error(`The replayed compaction has an invalid firstKept index: ${firstKept}.`);
    const { type, ordinal } = anchor;
    let seen = 0;
    const cut = this.entries.findIndex((entry) => entry.type === type && seen++ === ordinal);
    if (cut < 0) throw new Error(`Replay is missing ${type} #${ordinal + 1} for compaction firstKept ${firstKept}.`);
    return cut;
  }

  /** In a replay, apply a compaction recorded at this point, with the events around it. */
  private replayCompaction(rt: Runtime): CompactionRecord | undefined {
    if (!this.options.replay) return undefined;
    const key = `${this.entries.filter((e) => e.type === "user").length}:${this.entries.filter((e) => e.type === "model_response").length}`;
    const group = this.replayCompactions.get(key);
    if (!group) return undefined;
    const prepared = structuredClone(group);
    let rec: CompactionRecord | undefined;
    for (const { event, anchor } of prepared) {
      if (event.type !== "compaction") continue;
      if (event.ok) event.firstKept = this.replayCut(anchor, event.firstKept);
      rec = event;
    }
    this.replayCompactions.delete(key);
    for (const { event } of prepared) this.record(event, rt);
    return rec ? structuredClone(rec) : undefined;
  }

  /**
   * A side question: one request on the conversation so far plus `content` as a new user message, sent as the next
   * turn would be (same model, system prompt, tools, effort and output cap), so it reads the warm prompt cache.
   * Nothing is logged and no tool runs: calls in the reply are only named in `tools`. It may be asked while a run
   * is active; calls of that run still without a result get a placeholder one.
   */
  async aside(content: Content, opts: { signal?: AbortSignal; onText?: (text: string) => void } = {}): Promise<AsideResult> {
    const messages = structuredClone(this.messages);
    let i = messages.length - 1;
    while (i >= 0 && messages[i]!.role !== "assistant") i--;
    const turn = messages[i];
    if (turn && Array.isArray(turn.content)) {
      const done = new Set(
        messages
          .slice(i + 1)
          .flatMap((m) => (Array.isArray(m.content) ? m.content.flatMap((b) => (b.type === "tool_result" ? [b.tool_use_id] : [])) : [])),
      );
      for (const b of turn.content)
        if (b.type === "tool_use" && !done.has(b.id))
          apply(messages, { type: "tool_result", id: b.id, name: b.name, output: ASIDE_PENDING, isError: false });
    }
    messages.push({ role: "user", content });
    const added = this.estimate(this.system, messages) - this.estimate(this.system, this.messages);
    const now = this.size();
    const size = { tokens: now.tokens + added, estimated: now.estimated + added };
    const m = await this.provider.sample(this.request(messages, size), {
      signal: opts.signal ?? new AbortController().signal,
      emit: (e) => (e.type === "text" ? opts.onText?.(e.delta) : undefined),
    });
    return {
      text: m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(""),
      stopReason: m.stop_reason ?? "end_turn",
      tools: m.content.flatMap((b) => (b.type === "tool_use" ? [b.name] : [])),
      usage: {
        inputTokens: m.usage.input_tokens,
        outputTokens: m.usage.output_tokens,
        cacheReadTokens: m.usage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: m.usage.cache_creation_input_tokens ?? 0,
      },
    };
  }

  /**
   * Compact the conversation now (trigger "manual"): summarize all but its recent part and start a new epoch.
   * `instructions` is the user's focus for the summary. Throws while a run is active, when compaction is off,
   * when there is nothing to summarize, when a PreCompact hook refuses, and when the summary fails; a failure is
   * logged as a failed `compaction` event.
   */
  async compact(opts: { instructions?: string; signal?: AbortSignal } = {}): Promise<CompactionRecord> {
    if (this.running) throw new Error("Cannot compact a running agent.");
    if (this.options.compaction === false) throw new Error("Compaction is off for this agent.");
    this.running = true;
    try {
      const rt: Runtime = {
        path: this.name,
        nested: this.parentScope !== undefined,
        signal: opts.signal ?? new AbortController().signal,
        emit: () => {},
        forward: () => {},
        steers: [],
        approvals: new Map(),
        questions: new Map(),
        children: new Set(),
        depth: this.parentScope?.depth ?? 0,
        maxDepth: this.parentScope?.maxDepth ?? limit(this.options.maxDepth, 1, 0),
        limiter: this.parentScope?.limiter ?? new Limiter(1),
        childRuns: [],
        denied: [],
      };
      if (this.options.replay) {
        const rec = this.replayCompaction(rt);
        if (!rec) throw new Error("The replayed log has no compaction here.");
        if (!rec.ok) throw new Error(`Compaction failed: ${rec.error}`);
        return rec;
      }
      const out = await this.compactNow("manual", rt, { focus: opts.instructions });
      if (typeof out === "string") throw new Error(`A PreCompact hook refused to compact: ${out}`);
      if (!out.ok) throw new Error(`Compaction failed: ${out.error}`);
      return out;
    } finally {
      this.running = false;
    }
  }

  /**
   * Summarize the conversation before a cut point and start a new epoch (see compaction.ts): the summary request
   * first shares the last request's prefix, so its cache holds; if that fails, a text-only fallback with long
   * outputs clipped and the oldest exchanges dropped. Returns the logged record, or a PreCompact hook's refusal.
   */
  private async compactNow(
    trigger: CompactionTrigger,
    rt: Runtime,
    opts: { focus?: string; overflow?: ContextOverflowError; landing?: number } = {},
  ): Promise<CompactionRecord | string> {
    const log = this.entries;
    const n = log.length;
    const prev = lastEpoch(log);
    const prevRec = log[prev];
    const earlier = prevRec?.type === "compaction" && prevRec.ok ? prevRec : undefined;
    const tokensBefore = this.estimate(this.system, this.messages);
    // Unknown window: what the API reported, or a little less than what it refused.
    const overflow = opts.overflow;
    const window = this.window() ?? overflow?.limit ?? (overflow ? Math.floor(0.85 * (overflow.tokens ?? tokensBefore)) : undefined);
    const keep = this.compaction()?.keepTokens ?? keepFor(window);
    const usage = emptyUsage();
    const fail = (error: string): CompactionRecord => {
      const rec: CompactionRecord = { type: "compaction", trigger, ok: false, error, tokensBefore, ...(usage.inputTokens ? { usage } : {}) };
      this.record(rec, rt);
      return rec;
    };
    const cut = cutPoint(log, prev + 1, earlier?.firstKept ?? 0, keep);
    if (cut === undefined) return fail("there is nothing earlier to summarize");
    rt.emit({ type: "compaction_start", trigger, tokens: tokensBefore });

    const hookTrigger = trigger === "manual" ? "manual" : "auto";
    const pre = await this.fire({ event: "PreCompact", trigger: hookTrigger, ...(opts.focus ? { customInstructions: opts.focus } : {}) }, rt, {
      id: `compact:${n}`,
    });
    for (const r of pre.records) this.record(r, rt);
    if (pre.block) return pre.block;
    if (rt.signal.aborted) return fail("interrupted");
    const hook = pre.records.flatMap((r) => (r.context ? [r.context] : [])).join("\n\n");
    const instruction = summaryPrompt({ update: earlier !== undefined, focus: opts.focus, hook, custom: this.compaction()?.prompt });

    // A summary that fails its checks, or a request that does not fit, may work as the fallback; other API errors won't.
    const ask = async (req: ModelRequest): Promise<{ text: string } | { error: string; retry: boolean }> => {
      try {
        const m = await this.provider.sample(req, { signal: rt.signal, emit: () => {} });
        usage.inputTokens += m.usage.input_tokens;
        usage.outputTokens += m.usage.output_tokens;
        usage.cacheReadTokens += m.usage.cache_read_input_tokens ?? 0;
        usage.cacheWriteTokens += m.usage.cache_creation_input_tokens ?? 0;
        const checked = checkSummary(m, this.compaction()?.prompt === undefined);
        return checked.ok ? { text: checked.text } : { error: checked.error, retry: true };
      } catch (err) {
        return { error: err instanceof Error ? err.message : String(err), retry: isContextOverflow(err) };
      }
    };

    // Level 1: the conversation before the cut, as last sent, then the instruction as a message of its own. Not a
    // notice in the last message: that one may hold a question the model would answer instead.
    const before = fold(log.slice(0, cut));
    before.push({ role: "user", content: [{ type: "text", text: instruction }] });
    let summary = await ask(this.request(before));
    let fallback = false;
    if ("error" in summary && summary.retry && !rt.signal.aborted) {
      // Level 2: no tools, the conversation as text, long outputs clipped, the oldest exchanges dropped to fit.
      fallback = true;
      const budget = window ? window - reserveFor(window) : Number.POSITIVE_INFINITY;
      const text = transcript(log, earlier?.firstKept ?? 0, cut, earlier?.content ?? [], budget - estimateTokens(instruction) - 1_000);
      const fallbackMessages: Message[] = [{ role: "user", content: `${text}\n\n${instruction}` }];
      const cap = Math.min(this.options.maxTokens ?? 64000, 32_000);
      summary = await ask({
        ...this.request(fallbackMessages),
        system: FALLBACK_SYSTEM,
        tools: [],
        maxTokens: window ? outputCap(cap, window, estimateTokens(FALLBACK_SYSTEM) + estimateMessages(fallbackMessages)) : cap,
      });
    }
    if (rt.signal.aborted) return fail("interrupted");
    if ("error" in summary) return fail(summary.error);

    const skills = formatSkills(this.skillSet, this.skillBudget).text;
    const rec: CompactionRecord = {
      type: "compaction",
      trigger,
      ok: true,
      firstKept: cut,
      content: epochContent(summary.text, quotePrompts(log, cut, keep), skillBodies(log, cut)),
      skills,
      tokensBefore,
      tokensAfter: 0,
      usage,
      ...(opts.focus?.trim() ? { instructions: opts.focus.trim() } : {}),
      ...(fallback ? { fallback: true as const } : {}),
    };
    const system = [this.baseSystem, this.instructionsTail, skills, this.catalogTail].filter(Boolean).join("\n\n");
    rec.tokensAfter = this.estimate(system, fold([...log, rec]));
    if (rec.tokensAfter >= tokensBefore)
      return fail(`the summary did not make the conversation smaller (${rec.tokensAfter} of ${tokensBefore} tokens)`);
    // An automatic compaction must land well below the threshold, or the next request would compact again.
    if (opts.landing !== undefined && rec.tokensAfter > opts.landing)
      return fail(`the conversation stayed too large (${rec.tokensAfter} tokens; at most ${opts.landing} would last)`);

    this.record(rec, rt);
    this.autoFailures = 0;
    // The new epoch carries the current skills; changes waiting to be announced are in its listing.
    for (let i = this.notices.length - 1; i >= 0; i--) if (this.notices[i]!.source === "skills") this.notices.splice(i, 1);
    const loader = this.options.instructions;
    if (loader) {
      let now: Awaited<ReturnType<InstructionLoader>>;
      try {
        now = await loader(this.executor, rt.signal);
      } catch {
        now = { files: [...this.instructionFiles.values()], skipped: [] };
      }
      this.record({ type: "instructions", reason: "compact", files: now.files, skipped: now.skipped }, rt);
    }
    if (!rt.nested) {
      const start = await this.fire({ event: "SessionStart", source: "compact" }, rt, { id: `compact:${n}` });
      for (const r of start.records) this.record(r, rt);
    }
    const post = await this.fire({ event: "PostCompact", trigger: hookTrigger, summary: summary.text }, rt, { id: `compact:${n}` });
    for (const r of post.records) this.record(r, rt);
    return rec;
  }

  /** This agent's hooks: its callers' (outermost first), then its own that no caller already has. */
  private hooks(): readonly Hook[] {
    const own = this.options.hooks ?? [];
    return this.callerHooks.length ? [...this.callerHooks, ...own.filter((h) => !this.callerHooks.includes(h))] : own;
  }

  /** Run the hooks for an event, or in a replay apply what they did then. The caller records the outcome. */
  private async fire(input: Omit<HookInput, "agent" | "cwd">, rt: Runtime, opts: DispatchOptions): Promise<HookOutcome> {
    if (this.options.replay) {
      const hooks = isToolHook(input.event) ? this.replayTurn?.hooks : this.replayHooks;
      return outcomeOf(hooks?.get(`${input.event}|${opts.id}`) ?? []);
    }
    const hooks = this.hooks();
    if (!hooks.length) return { records: [] };
    return dispatch(hooks, { ...input, agent: rt.path, cwd: this.executor.cwd }, rt.signal, opts);
  }

  /**
   * This agent's gates: its callers' (outermost first), then its own unless a caller already has
   * the same one (a worker made with lead.fork() shares the lead's gate; "ask" twice asks once).
   */
  private gates(): readonly Gate[] {
    const own = this.options.canUseTool;
    return own && !this.callerGates.includes(own) ? [...this.callerGates, own] : this.callerGates;
  }

  /**
   * Decide whether a write/exec call may run. null = no gate configured (allowed, not logged).
   * Every gate must allow it: one refusal refuses it, and if any gate says "ask", it is asked once.
   */
  private async authorize(call: ToolUseBlock, tool: Tool, rt: Runtime, hookAsk?: string): Promise<{ allow: boolean; reason?: string } | null> {
    const gates = this.gates();
    if (!gates.length) return hookAsk ? { allow: false, reason: `A hook asked for approval (${hookAsk}), and nothing here can give it.` } : null;
    const cancelled = { allow: false, reason: "Cancelled: the user interrupted." };
    let ask = false;
    for (const gate of gates) {
      if (rt.signal.aborted) return cancelled;
      let answer: boolean | "ask" | { deny: string };
      try {
        const c = { id: call.id, name: call.name, input: call.input };
        answer = gate === "ask" ? "ask" : await gate(c, tool, rt.signal, hookAsk ? { ask: hookAsk } : undefined);
      } catch {
        return rt.signal.aborted ? cancelled : { allow: false, reason: "Approval check failed." };
      }
      if (rt.signal.aborted) return cancelled;
      if (answer === "ask") ask = true;
      else if (typeof answer === "object") return { allow: false, reason: answer.deny };
      else if (answer !== true) return { allow: false };
    }
    if (!ask) return { allow: true };
    rt.emit({
      type: "approval_request",
      id: call.id,
      name: call.name,
      input: call.input,
      permission: tool.permission,
      ...(hookAsk ? { reason: hookAsk } : {}),
    });
    return new Promise((resolve) => {
      const onAbort = () => resolve(cancelled);
      rt.signal.addEventListener("abort", onAbort, { once: true });
      rt.approvals.set(call.id, (d) => {
        rt.signal.removeEventListener("abort", onAbort);
        rt.approvals.delete(call.id);
        resolve(d);
      });
    });
  }

  /** Rejections are logged before approved calls run, even when they share an ID and appear later in the response. */
  private consumeReplayResult(id: string, name: string, output: string): void {
    const results = this.replayTurn?.results.get(id);
    if (!results?.length) return;
    const matches = (e: ToolResult) => e.isError === true && e.name === name;
    let index = results.findIndex((e) => matches(e) && e.output === output);
    if (index < 0) index = results.findIndex(matches);
    if (index >= 0) results.splice(index, 1);
  }

  /** Run a response's tool calls. Returns why a hook stopped the run, if one did. */
  private async runTools(calls: ToolUseBlock[], truncated: boolean, rt: Runtime): Promise<string | undefined> {
    const approved: { call: ToolUseBlock; tool: Tool; check?: () => Promise<boolean> }[] = [];
    let stop: string | undefined;
    const post = async (call: ToolUseBlock, tool: Tool | undefined, output: string, isError: boolean, refused?: HookInput["refused"]) => {
      const out = await this.fire(
        {
          event: isError ? "PostToolUseFailure" : "PostToolUse",
          call: { id: call.id, name: call.name, input: call.input },
          ...(tool ? { tool: { name: tool.name, permission: tool.permission } } : {}),
          output,
          ...(refused ? { refused } : {}),
        },
        rt,
        { id: call.id },
      );
      for (const r of out.records) this.record(r, rt);
      stop ??= out.stop;
    };
    /** A call that does not run: its error result, then (unless the run was interrupted) PostToolUseFailure. */
    const fail = async (call: ToolUseBlock, output: string, refused?: HookInput["refused"], tool?: Tool) => {
      this.record({ type: "tool_result", id: call.id, name: call.name, output, isError: true }, rt);
      if (refused !== "denied") this.consumeReplayResult(call.id, call.name, output);
      if (refused && !rt.signal.aborted) await post(call, tool, output, true, refused);
    };
    const approve = async (call: ToolUseBlock, tool: Tool, ask?: string) => {
      const decision = await this.authorize(call, tool, rt, ask);
      if (!decision) return true;
      this.record({ type: "approval", id: call.id, allow: decision.allow, ...(decision.reason ? { reason: decision.reason } : {}) }, rt);
      if (decision.allow) return true;
      rt.denied.push({ id: call.id, name: call.name });
      await fail(call, decision.reason ?? "Permission denied by the user. Don't retry it; ask how to proceed.", "denied", tool);
      return false;
    };

    for (let [i, call] of calls.entries()) {
      // A response cut off at max_tokens may end in a truncated tool input: never run it.
      const cut = truncated && i === calls.length - 1;
      let tool = this.toolMap.get(call.name);
      let unknown = `Unknown tool: ${call.name}`;
      // tool_call stands for the deferred tool it names: everything below sees that tool and its arguments.
      if (!cut && tool && call.name === "tool_call" && this.options.deferred && !validate(tool.inputSchema, call.input)) {
        const { name, arguments: args } = call.input as { name: string; arguments?: unknown };
        tool = this.options.deferred.get(name);
        unknown = `Unknown deferred tool: ${name}. tool_search finds the available ones.`;
        call = { ...call, name: tool?.name ?? name, input: args ?? {} };
      }
      rt.emit({ type: "tool_call", id: call.id, name: call.name, input: call.input });
      if (cut) await fail(call, "Tool input was cut off at max_tokens. Retry with a smaller input.", "cut", tool);
      else if (!tool) await fail(call, unknown, "unknown");
      else if (rt.signal.aborted) await fail(call, "Cancelled: the user interrupted.");
      else {
        const invalid = validate(tool.inputSchema, call.input);
        if (invalid) {
          await fail(call, `Invalid input: ${invalid}`, "invalid", tool);
          continue;
        }
        const pre = await this.fire(
          { event: "PreToolUse", call: { id: call.id, name: call.name, input: call.input }, tool: { name: tool.name, permission: tool.permission } },
          rt,
          { id: call.id, check: (input) => validate(tool.inputSchema, input) },
        );
        for (const r of pre.records) this.record(r, rt);
        stop ??= pre.stop;
        if (rt.signal.aborted) {
          await fail(call, "Cancelled: the user interrupted.");
          continue;
        }
        if (pre.block) {
          await fail(call, `Blocked by a hook: ${pre.block}`, "hook", tool);
          continue;
        }
        if (pre.input !== undefined) call = { ...call, input: pre.input };
        const hasReplayed = (this.replayTurn?.results.get(call.id)?.length ?? 0) > 0;
        const check = tool.permission !== "read" || pre.ask ? () => approve(call, tool, pre.ask) : undefined;
        if (check && !hasReplayed && !(await check())) continue;
        approved.push({ call, tool, check: hasReplayed ? check : undefined });
      }
    }

    const batch = approved.map((a) => {
      const results = this.replayTurn?.results.get(a.call.id);
      const index = results?.findIndex((e) => e.name === a.call.name) ?? -1;
      return { ...a, replayed: results?.splice(Math.max(index, 0), 1)[0] };
    });
    const ctx: GatedContext = {
      exec: this.executor,
      signal: rt.signal,
      agent: rt.path,
      emit: rt.forward,
      attach: (send) => {
        rt.children.add(send);
        return () => rt.children.delete(send);
      },
      depth: rt.depth,
      [GATES]: this.gates(),
      [HOOKS]: this.hooks(),
      [SPAWN]: { depth: rt.depth, maxDepth: rt.maxDepth, limiter: rt.limiter, report: (c) => rt.childRuns.push(c) },
    };
    scopeOf.set(ctx.attach, ctx[SPAWN]!);
    scopeOf.set(ctx.emit, ctx[SPAWN]!);
    gatesOf.set(ctx.attach, ctx[GATES]!);
    gatesOf.set(ctx.emit, ctx[GATES]!);
    hooksOf.set(ctx.attach, ctx[HOOKS]!);
    hooksOf.set(ctx.emit, ctx[HOOKS]!);
    /** ToolContext.ask for one call: ids are the call's, then #2, #3. */
    const askFor = (callId: string) => {
      let n = 0;
      return async (questions: Question[]): Promise<Answer> => {
        if (rt.depth > 0) throw new ToolError("A sub-agent can't ask the user. Put the open question in your final answer instead.");
        const answerer = this.options.askUser;
        if (!answerer) throw new ToolError("Nobody can answer questions here. Decide yourself, and say what you assumed.");
        const cancelled = () => new ToolError("Cancelled: the user interrupted.");
        if (rt.signal.aborted) throw cancelled();
        const id = n++ ? `${callId}#${n}` : callId;
        const got = await answerer(questions, rt.signal);
        if (rt.signal.aborted) throw cancelled();
        if (got !== "client") return checkAnswer(got, questions.length);
        rt.emit({ type: "question_request", id, questions });
        return new Promise<Answer>((resolve, reject) => {
          const onAbort = () => (rt.questions.delete(id), reject(cancelled()));
          rt.signal.addEventListener("abort", onAbort, { once: true });
          rt.questions.set(id, {
            count: questions.length,
            resolve: (a) => {
              rt.signal.removeEventListener("abort", onAbort);
              rt.questions.delete(id);
              resolve(a);
            },
          });
        });
      };
    };
    /** ToolContext.output for one call: tool_output events until its result is in. */
    const finished = new Set<string>();
    const outputFor = (callId: string) => (text: string) => {
      if (text && !finished.has(callId)) rt.emit({ type: "tool_output", id: callId, delta: text });
    };
    const exec = async ({ call, tool, replayed, check }: (typeof batch)[number]) => {
      if (!replayed && rt.signal.aborted) {
        this.record({ type: "tool_result", id: call.id, name: call.name, output: "Cancelled: the user interrupted.", isError: true }, rt);
        return;
      }
      // A partial log can have fewer results than calls sharing an ID. Only a bound result bypasses approval.
      if (!replayed && check && !(await check())) return;
      let output: ToolOutput;
      let isError = false;
      if (replayed) ({ output, isError } = replayed);
      else if (tool.spawns && rt.depth >= rt.maxDepth) {
        isError = true;
        output = nestingError(rt.depth, rt.maxDepth);
      } else
        try {
          output = checkOutput(await tool.run(call.input, { ...ctx, ask: askFor(call.id), output: outputFor(call.id) }));
        } catch (err) {
          isError = true;
          const msg = err instanceof Error ? err.message : String(err);
          output = err instanceof ToolError ? msg : `Tool failed: ${msg}`;
        }
      finished.add(call.id);
      this.record({ type: "tool_result", id: call.id, name: call.name, output, isError }, rt);
      await post(call, tool, outputText(output), isError);
    };

    // Read-only tools (including read-only sub-agents) run in parallel; anything with side effects runs in order.
    if (batch.every((a) => a.tool.permission === "read")) await Promise.all(batch.map(exec));
    else for (const a of batch) await exec(a);
    return stop;
  }
}
