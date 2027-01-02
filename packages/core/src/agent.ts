// The Pure Agent kernel. An `Agent` holds one conversation: its log, what a request is made of, and the calls that start,
// continue and fork it. The loop of a run is in loop.ts; the other parts are put together here. No UI, no global state.
import { randomUUID } from "node:crypto";
import { AnthropicProvider, DEFAULT_MODEL, type JSONSchema, type ModelEvent, type ModelRequest, type Provider } from "@pure-agent/ai";
import { outputCap, type CompactionRecord, type ContextUsage } from "./compaction.js";
import { asideMessages } from "./aside.js";
import { steered, stopBackground, stopWork, takeReports } from "./background.js";
import { killsDone } from "./process-tree.js";
import { CallIds, nextCallTurn, UsedCallIds } from "./call-ids.js";
import { Channel } from "./channel.js";
import { Compactor, type CompactionRun, type InstructionSource } from "./compactor.js";
import { ContextMeter, type Size } from "./context-meter.js";
import { checkHooks, dispatch, HOOK_LIMITS, outcomeOf, type DispatchOptions, type Hook, type HookInput, type HookOutcome } from "./hooks.js";
import { toolCallTool, toolSearchTool } from "./deferred.js";
import type { Gate } from "./gates.js";
import { LocalExecutor } from "./local.js";
import { apply, fold } from "./log.js";
import { Loop, STRUCTURED_OUTPUT, type LoopState } from "./loop.js";
import { checkNotice, type Notice } from "./notice.js";
import type { AgentOptions, StreamOptions } from "./options.js";
import { Replay } from "./replay.js";
import { deliver, newRuntime, type Runtime } from "./runtime.js";
import { formatSkills, skillBudgetChars, skillsChange, skillTool, type Skill } from "./skills.js";
import { SystemPrompt } from "./system-prompt.js";
import { agentTool, treeLimits, type AsToolOptions, type Nesting, type SubAgentHost } from "./sub-agent.js";
import { ToolRunner } from "./tool-runner.js";
import { coreTools } from "./tools/index.js";
import type { AsideResult, Content, Effort, Envelope, Executor, Input, LogEvent, Message, ModelResponse, Run, RunResult, Tool } from "./types.js";
import { usageOf } from "./usage.js";
import { checkSchema } from "./validate.js";

export function defaultSystemPrompt(exec: Executor): string {
  return [
    "You are a coding agent. You work through tools.",
    `Working directory: ${exec.cwd}`,
    `Platform: ${exec.platform === "win32" ? "Windows" : "POSIX"}; shell: ${exec.shell}`,
    "Be concise.",
    'A <notice source="..."> block in a user message is context from this environment (the user\'s hooks, changed instruction files), not something the user typed.',
  ].join("\n");
}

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
export class Agent {
  readonly name: string;
  readonly model: string;
  readonly tools: readonly Tool[];
  readonly executor: Executor;
  private readonly options: AgentOptions;
  readonly provider: Provider;
  private readonly prompt: SystemPrompt;
  private readonly skillBudget: number;
  private skillSet: Skill[];
  private readonly entries: LogEvent[];
  private readonly messages: Message[];
  private turnOffset = 0;
  /** The call ids of this conversation and of those that this agent and the ones it is a fork of had before. */
  private usedIds: UsedCallIds;
  /** The recorded log that stands in for the model, files, tools and hooks (AgentOptions.replay). */
  private readonly replay?: Replay;
  /** Notices waiting for the next model turn (see notice()). */
  private readonly notices: Notice[] = [];
  /** Gates of the callers when this agent runs as a tool (set by asTool() on its fresh fork). */
  private callerGates: readonly Gate[] = [];
  /** Hooks of the callers, likewise. */
  private callerHooks: readonly Hook[] = [];
  /** Set by asTool() on the worker: its depth, and the limits of the tree it runs in. */
  private nesting?: Nesting;
  private readonly meter: ContextMeter;
  private readonly compactor: Compactor;
  private readonly toolRunner: ToolRunner;
  private readonly loop: Loop;
  private readonly state: LoopState = { started: false, resumed: false };
  private running = false;

  constructor(options: AgentOptions = {}) {
    this.options = options.cacheKey ? options : { ...options, cacheKey: randomUUID() };
    options = this.options;
    this.name = options.name ?? "agent";
    this.model = options.model ?? DEFAULT_MODEL;
    this.skillSet = [...(options.skills ?? [])];
    this.skillBudget = options.skillBudgetTokens ? 4 * options.skillBudgetTokens : skillBudgetChars();
    const listing = formatSkills(this.skillSet, this.skillBudget);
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
      tools = [...tools, structuredOutputTool(options.output.schema, (v) => (this.state.accepted = { value: v }))];
    }
    this.tools = tools;
    const toolMap = new Map(this.tools.map((t) => [t.name, t]));
    if (toolMap.size !== this.tools.length) throw new Error("Tool names must be unique");
    this.executor = options.executor ?? new LocalExecutor(options.cwd);
    this.provider = options.provider ?? new AnthropicProvider({ client: options.client, compat: options.compat });
    this.prompt = new SystemPrompt(options.system ?? defaultSystemPrompt(this.executor), listing.text, () => this.options.appendSystem);
    checkHooks(options.hooks ?? []);
    this.entries = structuredClone(options.log ?? []);
    this.usedIds = new UsedCallIds(this.entries);
    this.state.resumed = this.entries.length > 0;
    for (const e of this.entries) this.prompt.follow(e);
    this.messages = fold(this.entries);
    if (options.replay) this.replay = new Replay(options.replay);
    const conversation = { log: this.entries, messages: this.messages, system: () => this.prompt.text };
    // Read when used, like every other option.
    const settings = () => (this.options.compaction === false ? undefined : (this.options.compaction ?? {}));
    this.meter = new ContextMeter(conversation, this.tools, settings);
    this.compactor = new Compactor({
      conversation,
      meter: this.meter,
      provider: this.provider,
      settings,
      maxTokens: () => this.options.maxTokens ?? 64000,
      request: (messages) => this.request(messages),
      skills: () => formatSkills(this.skillSet, this.skillBudget).text,
      epochSystem: (skills) => this.prompt.epoch(skills),
    });
    this.toolRunner = new ToolRunner({
      tools: toolMap,
      executor: this.executor,
      options: this.options,
      replay: this.replay,
      gates: () => this.gates(),
      hooks: () => this.hooks(),
    });
    this.loop = new Loop({
      options: this.options,
      log: this.entries,
      state: this.state,
      replay: this.replay,
      compactor: this.compactor,
      toolRunner: this.toolRunner,
      loadInstructions: (rt) => this.loadInstructions(rt),
      logNews: (rt) => this.logNews(rt),
      sample: (rt, toolChoice) => this.sample(rt, toolChoice),
      compactionRun: (rt) => this.compactionRun(rt),
      replayCompaction: (rt) => this.replayCompaction(rt),
    });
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
    this.replay?.leaveTurn();
    this.messages.length = 0;
    this.notices.length = 0;
    this.state.started = false;
    this.state.resumed = false;
    this.prompt.reset();
    this.meter.reset();
    this.compactor.reset();
  }

  /** Before each model turn: log what the model has to be told: deferred tools, background reports, notices. */
  private logNews(rt: Runtime): void {
    this.loadCatalog(rt);
    const background = rt.background();
    for (const report of background ? takeReports(background) : []) {
      this.notices.push(checkNotice(report));
      rt.childRuns.push(...(report.children ?? []));
    }
    for (const n of this.notices.splice(0)) this.record({ type: "notice", ...n }, rt);
  }

  /** Before each model turn: log the catalog of deferred tools on the first, what changed in it on a later one. */
  private loadCatalog(rt: Runtime): void {
    const deferred = this.options.deferred;
    if (!deferred) return;
    if (this.replay) {
      const rec = this.replay.catalog(this.entries);
      if (rec) this.record(rec, rt);
      return;
    }
    this.prompt.loadCatalog(deferred, (e) => this.record(e, rt));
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

  /** At the start of a run: log the instruction files on the first, what changed in them on a later one. */
  private loadInstructions(rt: Runtime): Promise<void> | undefined {
    const loader = this.options.instructions;
    if (!loader) return;
    if (this.replay) {
      const rec = this.replay.instructions(this.entries);
      if (rec) this.record(rec, rt);
      return;
    }
    return this.prompt.loadInstructions(
      () => loader(this.executor, rt.signal),
      (e) => this.record(e, rt),
    );
  }

  /**
   * End the session: run SessionEnd hooks (1.5 s for all of them) and log what they did. Call it when the
   * conversation is over (the app exits, or starts a new one). Nothing happens while there is no conversation.
   * `last`: notices for the log before that, which the model reads when the conversation goes on some day.
   */
  async end(reason = "exit", last: readonly { content: string; source?: string }[] = []): Promise<void> {
    if (!this.state.started && !this.entries.length) return;
    this.state.started = false;
    if (this.replay) return;
    const add = (e: LogEvent) => {
      this.entries.push(e);
      apply(this.messages, structuredClone(e));
    };
    for (const n of last) add({ type: "notice", ...checkNotice(n) });
    const input: HookInput = { event: "SessionEnd", agent: this.name, cwd: this.executor.cwd, reason };
    const out = await dispatch(this.hooks(), input, new AbortController().signal, { id: "session", budgetMs: HOOK_LIMITS.sessionEnd });
    for (const r of out.records) add(r);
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
   * A session that has started here does not start again there: no SessionStart hook runs, new ones included.
   */
  continueWith(overrides: AgentOptions = {}): Agent {
    const next = this.fork({ log: this.entries, output: this.options.output, background: this.options.background, ...overrides });
    next.notices.push(...this.notices.splice(0));
    next.state.started = this.state.started;
    next.state.resumed = this.state.resumed;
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
    fork.usedIds = new UsedCallIds(fork.entries, this.usedIds); // what answers a call here must not answer one of the fork's
    return fork;
  }

  /**
   * Expose this agent as a tool. Each call runs a fresh fork; its events are forwarded into the
   * caller's stream under a nested path. The tool's permission is the highest among this agent's
   * tools (read when asked, so it follows tools added later), so only read-only sub-agents run in
   * parallel, and every write/exec call the fork makes passes the callers' gates as well as its own.
   */
  asTool(opts: AsToolOptions): Tool<{ task: string }> {
    const fork: SubAgentHost["fork"] = (overrides, caller) => {
      const worker = this.fork(overrides);
      worker.callerGates = caller.gates;
      worker.callerHooks = caller.hooks;
      worker.nesting = caller.nesting;
      return worker;
    };
    return agentTool({ tools: this.tools, options: this.options, fork }, opts);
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

    const ids = new CallIds(opts.path !== undefined);
    const rt: Runtime = newRuntime({
      path,
      nested: opts.path !== undefined,
      signal: ctrl.signal,
      ids,
      usedIds: opts.path === undefined ? this.usedIds : new UsedCallIds(this.entries),
      emit: (event) => out.push({ seq: seq++, agent: path, time: Date.now(), event: ids.event(event) }),
      forward: (env) => out.push({ ...env, seq: seq++ }),
      record: (ev) => this.record(ev, rt),
      fire: (input, opts) => this.fire(input, rt, opts),
      background: () => (rt.nested || this.replay ? undefined : this.options.background),
      beforeTools: opts.beforeTools,
      ...(this.nesting ?? { depth: 0, ...treeLimits(this.options) }),
    });

    let over = false;
    const send = (input: Input) => {
      if (input.type === "interrupt") {
        const kept = rt.keep === true;
        rt.keep = input.keep === true && (kept || !ctrl.signal.aborted);
        if (rt.keep) steered(rt, true);
        // The run ends already and has left its work going: now that is to stop too.
        else if (kept && !over) void stopWork(rt);
        ctrl.abort();
      } else if (input.type === "notice") this.notices.push(checkNotice(input));
      else deliver(input, rt);
    };

    const timeout = this.replay ? undefined : this.options.timeout;
    const timer =
      timeout === undefined
        ? undefined
        : setTimeout(() => {
            rt.timedOut = true;
            ctrl.abort();
          }, timeout);
    const result = this.loop
      .run(input, rt)
      .catch(async (err: unknown) => {
        const { aborted } = ctrl.signal; // as it failed: an interrupt while the background stops changes nothing
        await stopBackground(rt);
        await killsDone(); // as at any other end of a run
        // An interrupt is not a failure; anything else ends the run's part of the log, as done would. A replay
        // reproduces a log and adds nothing to it.
        if (!aborted && !this.replay) {
          const message = err instanceof Error ? err.message : String(err);
          this.record({ type: "failure", message, retryable: (err as { retryable?: boolean }).retryable === true, time: Date.now() }, rt);
        }
        throw err;
      })
      .finally(() => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        over = true;
        this.running = false;
        out.close();
      });
    result.catch(() => {}); // surfaced via run.result; don't crash on an unobserved rejection

    return { send, result, [Symbol.asyncIterator]: () => out[Symbol.asyncIterator]() };
  }

  // -------------------------------------------------------------------------

  private record(ev: LogEvent, rt: Runtime): void {
    this.prompt.follow(ev);
    if (ev.type === "model_response") for (const ids of [this.usedIds, rt.usedIds]) ids.add(ev.message.content); // a replay's too
    this.entries.push(ev);
    if (ev.type === "compaction" && ev.ok) {
      // A new epoch: the conversation rebuilt from the record.
      this.messages.splice(0, this.messages.length, ...fold(this.entries));
    } else apply(this.messages, structuredClone(ev));
    rt.emit(ev);
  }

  /** One model turn: from the replay log if there is one, otherwise streamed from the API. */
  private async sample(rt: Runtime, toolChoice?: "none"): Promise<ModelResponse> {
    const replayed = this.replay?.nextTurn();
    if (replayed) {
      for (const b of replayed.message.content) if (b.type === "text") rt.emit({ type: "text", delta: b.text });
      return replayed;
    }
    const req = this.request(this.messages, this.meter.size());
    // The provider's own retries go into the log too: they say why a turn took long.
    rt.saying = "";
    const emit = (e: ModelEvent) => {
      if (e.type === "retry") return this.record({ type: "retry", reason: e.reason, time: Date.now() }, rt);
      if (e.type === "text") rt.saying += e.delta;
      rt.emit(e);
    };
    const message = await this.provider.sample(toolChoice ? { ...req, toolChoice } : req, { signal: rt.signal, emit });
    const content = rt.usedIds.name(message.content, this.nextTurn());
    return { type: "model_response", message: { ...message, content }, provider: this.provider.name, time: Date.now() };
  }

  private nextTurn(): number {
    return nextCallTurn(this.entries, this.turnOffset);
  }

  /**
   * The system prompt and the tools are the same in every request of this agent; the messages only grow. So each
   * request starts with the previous one, byte for byte, and the provider's prompt cache keeps hitting. Anything
   * that changes mid-session reaches the model as a notice, never as an edit to what was already sent.
   */
  private request(messages: Message[], size?: Size): ModelRequest {
    const maxTokens = this.options.maxTokens ?? 64000;
    const window = this.meter.window();
    const cap = (s: Size) => outputCap(maxTokens, window!, s.tokens, s.estimated);
    return {
      model: this.model,
      system: this.prompt.text,
      messages,
      turn: this.nextTurn(),
      tools: this.tools,
      // With a known window, the output cap leaves room for the input, so a long conversation is not refused for it.
      // Given the size contextUsage() counts, the reserve that compaction keeps is left for the reply.
      maxTokens: window ? cap(size ?? { tokens: this.meter.estimate(this.prompt.text, messages) }) : maxTokens,
      effort: this.options.effort ?? ("high" as Effort),
      cacheKey: this.options.cacheKey,
      showThinking: this.options.showThinking !== false,
      fallbacks: this.options.fallbacks !== false,
    };
  }

  /**
   * How full the conversation is: the input tokens the last response of this epoch reported, plus an estimate of
   * everything after it (that response included); before the first response of an epoch, an estimate of the
   * whole request. Output tokens are not counted: they hold reasoning that is never sent again.
   */
  contextUsage(): ContextUsage {
    return this.meter.usage();
  }

  /** In a replay, apply a compaction recorded at this point, with the events around it. */
  private replayCompaction(rt: Runtime): CompactionRecord | undefined {
    const events = this.replay?.compaction(this.entries);
    if (!events) return undefined;
    let rec: CompactionRecord | undefined;
    for (const e of events) {
      if (e.type === "compaction") rec = e;
      this.record(e, rt);
    }
    return rec && structuredClone(rec);
  }

  /**
   * A side question: one request on the conversation so far plus `content` as a new user message, sent as the next
   * turn would be (same model, system prompt, tools, effort and output cap), so it reads the warm prompt cache.
   * Nothing is logged and no tool runs: calls in the reply are only named in `tools`. It may be asked while a run
   * is active; calls of that run still without a result get a placeholder one.
   */
  async aside(content: Content, opts: { signal?: AbortSignal; onText?: (text: string) => void } = {}): Promise<AsideResult> {
    const messages = asideMessages(this.messages, content);
    const added = this.meter.estimate(this.prompt.text, messages) - this.meter.estimate(this.prompt.text, this.messages);
    const now = this.meter.size();
    const size = { tokens: now.tokens + added, estimated: now.estimated + added };
    const m = await this.provider.sample(this.request(messages, size), {
      signal: opts.signal ?? new AbortController().signal,
      emit: (e) => (e.type === "text" ? opts.onText?.(e.delta) : undefined),
    });
    return {
      text: m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join(""),
      stopReason: m.stop_reason ?? "end_turn",
      tools: m.content.flatMap((b) => (b.type === "tool_use" ? [b.name] : [])),
      usage: usageOf(m),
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
      const rt: Runtime = newRuntime({
        path: this.name,
        nested: this.nesting !== undefined,
        signal: opts.signal ?? new AbortController().signal,
        ids: new CallIds(false),
        usedIds: this.usedIds,
        emit: () => {},
        forward: () => {},
        record: (ev) => this.record(ev, rt),
        fire: (input, opts) => this.fire(input, rt, opts),
        background: () => undefined,
        ...(this.nesting ?? { depth: 0, ...treeLimits(this.options) }),
      });
      if (this.replay) {
        const rec = this.replayCompaction(rt);
        if (!rec) throw new Error("The replayed log has no compaction here.");
        if (!rec.ok) throw new Error(`Compaction failed: ${rec.error}`);
        return rec;
      }
      const out = await this.compactor.compact("manual", this.compactionRun(rt), { focus: opts.instructions });
      if (typeof out === "string") throw new Error(`A PreCompact hook refused to compact: ${out}`);
      if (!out.ok) throw new Error(`Compaction failed: ${out.error}`);
      return out;
    } finally {
      this.running = false;
    }
  }

  /** What the compactor needs of a run. A replay compacts only where its log did, so its automatic compaction is off. */
  private compactionRun(rt: Runtime): CompactionRun {
    return {
      signal: rt.signal,
      nested: rt.nested,
      paused: this.replay !== undefined,
      emit: rt.emit,
      record: (e) => this.record(e, rt),
      fire: (input, id) => this.fire(input, rt, { id }),
      openEpoch: () => this.openEpoch(rt),
      remind: () => {
        // Asked of the option: a compact() between runs has no background work of its own, and a server may be running.
        const going = rt.nested || this.replay ? undefined : this.options.background?.remind?.();
        if (going) this.record({ type: "notice", ...checkNotice(going) }, rt);
      },
    };
  }

  /** See CompactionRun. */
  private openEpoch(rt: Runtime): InstructionSource | undefined {
    // The new epoch carries the current skills; changes waiting to be announced are in its listing.
    for (let i = this.notices.length - 1; i >= 0; i--) if (this.notices[i]!.source === "skills") this.notices.splice(i, 1);
    const loader = this.options.instructions;
    if (!loader) return undefined;
    return {
      load: () => loader(this.executor, rt.signal),
      current: () => ({ files: this.prompt.files(), skipped: [] }),
    };
  }

  /** This agent's hooks: its callers' (outermost first), then its own that no caller already has. */
  private hooks(): readonly Hook[] {
    const own = this.options.hooks ?? [];
    return this.callerHooks.length ? [...this.callerHooks, ...own.filter((h) => !this.callerHooks.includes(h))] : own;
  }

  /** Run the hooks for an event, or in a replay apply what they did then. The caller records the outcome. */
  private async fire(input: Omit<HookInput, "agent" | "cwd">, rt: Runtime, opts: DispatchOptions): Promise<HookOutcome> {
    if (this.replay) return outcomeOf(this.replay.hooks(input.event, opts.id));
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
}
