// The Pure Agent kernel: one loop. Sample a model turn, run its tool calls, record everything, repeat.
// Inputs (steer / approve / interrupt) are applied at turn boundaries. No UI, no global state.
import { AnthropicProvider, DEFAULT_MODEL, type AnthropicProviderOptions, type ModelRequest, type Provider, type ToolUseBlock } from "@pure-agent/ai";
import { Channel } from "./channel.js";
import { LocalExecutor } from "./local.js";
import { apply, fold } from "./log.js";
import { coreTools } from "./tools/index.js";
import {
  ToolError,
  type AgentEvent,
  type CanUseTool,
  type Content,
  type Effort,
  type Envelope,
  type Executor,
  type Input,
  type LogEvent,
  type Message,
  type ModelMessage,
  type Permission,
  type Run,
  type RunResult,
  type StopReason,
  type Tool,
  type ToolContext,
  type ToolOutput,
  type Usage,
} from "./types.js";
import { validate } from "./validate.js";

export interface AgentOptions {
  /** Name used as the root of event paths. Default "agent". */
  name?: string;
  /** Default claude-opus-5-5. */
  model?: string;
  /** Default "high". */
  effort?: Effort;
  /** System prompt. Default: defaultSystemPrompt(executor). */
  system?: string;
  /** Default: coreTools (read, write, edit, shell). [] for a tool-less agent. */
  tools?: Tool[];
  /** Where tools act. Default: a LocalExecutor at `cwd`. */
  executor?: Executor;
  /** Shortcut for `executor: new LocalExecutor(cwd)`. */
  cwd?: string;
  /** Max model turns per run. Default 100. */
  maxTurns?: number;
  /** Max output tokens per model turn. Default 64000. */
  maxTokens?: number;
  /** Gate for write/exec tools. A function, or "ask" (approval_request events). Default: allow all. */
  canUseTool?: CanUseTool | "ask";
  /** A log to resume from (agent.log of an earlier agent). */
  log?: LogEvent[];
  /** Replay a recorded log: model responses come from it; tool results too unless tools: "execute". */
  replay?: { log: LogEvent[]; tools?: "replay" | "execute" };
  /** Stream summarized thinking as `thinking` events. Default true. */
  showThinking?: boolean;
  /** On a safety refusal, let the API retry on a fallback model. Default true. */
  fallbacks?: boolean;
  /**
   * For Anthropic-compatible endpoints: send only standard Messages fields. Leaves out thinking,
   * output_config (effort), cache_control, betas, fallbacks and eager_input_streaming. Default false.
   */
  compat?: boolean;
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
    "Work until the task is done, and verify your work when you can. Be concise.",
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
type GatedContext = ToolContext & { [GATES]?: readonly Gate[] };
const gatesOf = new WeakMap<object, readonly Gate[]>();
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

interface Runtime {
  path: string;
  signal: AbortSignal;
  emit(event: AgentEvent): void;
  forward(env: Envelope): void;
  steers: Content[];
  approvals: Map<string, (decision: { allow: boolean; reason?: string }) => void>;
  children: Set<(input: Input) => void>;
}

export class Agent {
  readonly name: string;
  readonly model: string;
  readonly tools: readonly Tool[];
  readonly executor: Executor;
  private readonly options: AgentOptions;
  readonly provider: Provider;
  private readonly toolMap: Map<string, Tool>;
  private readonly system: string;
  private readonly entries: LogEvent[];
  private readonly messages: Message[];
  private readonly replayResponses: ModelMessage[];
  private readonly replayResults: Map<string, Extract<LogEvent, { type: "tool_result" }>>;
  /** Notices waiting for the next model turn (see notice()). */
  private readonly notices: Notice[] = [];
  /** Gates of the callers when this agent runs as a tool (set by asTool() on its fresh fork). */
  private callerGates: readonly Gate[] = [];
  private running = false;

  constructor(options: AgentOptions = {}) {
    this.options = options;
    this.name = options.name ?? "agent";
    this.model = options.model ?? DEFAULT_MODEL;
    this.tools = options.tools ?? coreTools;
    this.toolMap = new Map(this.tools.map((t) => [t.name, t]));
    if (this.toolMap.size !== this.tools.length) throw new Error("Tool names must be unique");
    this.executor = options.executor ?? new LocalExecutor(options.cwd);
    this.provider = options.provider ?? new AnthropicProvider({ client: options.client, compat: options.compat });
    this.system = options.system ?? defaultSystemPrompt(this.executor);
    this.entries = structuredClone(options.log ?? []);
    this.messages = fold(this.entries);
    const replay = options.replay?.log ?? [];
    this.replayResponses = replay.flatMap((e) => (e.type === "model_response" ? [e.message] : []));
    this.replayResults = new Map(
      options.replay?.tools === "execute" ? [] : replay.flatMap((e) => (e.type === "tool_result" ? [[e.id, e] as const] : [])),
    );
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
    this.messages.length = 0;
    this.notices.length = 0;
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

  /** A new agent with the same configuration and an empty log. */
  fork(overrides: AgentOptions = {}): Agent {
    // A fork shares the provider unless it brings its own: a provider, a client, or compat for the Anthropic one.
    const own = overrides.client !== undefined || (overrides.compat !== undefined && this.provider instanceof AnthropicProvider);
    const provider = overrides.provider ?? (own ? undefined : this.provider);
    return new Agent({ ...this.options, executor: this.executor, log: undefined, replay: undefined, ...overrides, provider });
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
      run: async ({ task }, ctx) => {
        const worker = this.fork();
        worker.callerGates = callerGates(ctx);
        const run = worker.stream(task, { signal: ctx.signal, path: `${ctx.agent}/${opts.name}#${++calls}` });
        const detach = ctx.attach((input) => run.send(input));
        try {
          for await (const env of run) ctx.emit(env);
          const r = await run.result;
          const body = r.result || "(no text returned)";
          return r.stopReason === "end_turn" ? body : `${body}\n\n[agent stopped: ${r.stopReason}]`;
        } finally {
          detach();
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
      signal: ctrl.signal,
      emit: (event) => out.push({ seq: seq++, agent: path, time: Date.now(), event }),
      forward: (env) => out.push({ ...env, seq: seq++ }),
      steers: [],
      approvals: new Map(),
      children: new Set(),
    };

    const send = (input: Input) => {
      if (input.type === "interrupt") ctrl.abort();
      else if (input.type === "steer") rt.steers.push(input.content);
      else if (input.type === "notice") this.notices.push(checkNotice(input));
      // Only a literal `true` approves: inputs can come from JSON, where "false" is truthy.
      else if (rt.approvals.has(input.id))
        rt.approvals.get(input.id)!({ allow: input.allow === true, ...(typeof input.reason === "string" ? { reason: input.reason } : {}) });
      else for (const child of rt.children) child(input); // approval for a nested agent
    };

    const result = this.drive(input, rt).finally(() => {
      opts.signal?.removeEventListener("abort", onAbort);
      this.running = false;
      out.close();
    });
    result.catch(() => {}); // surfaced via run.result; don't crash on an unobserved rejection

    return { send, result, [Symbol.asyncIterator]: () => out[Symbol.asyncIterator]() };
  }

  // -------------------------------------------------------------------------

  private record(ev: LogEvent, rt: Runtime): void {
    this.entries.push(ev);
    apply(this.messages, structuredClone(ev));
    rt.emit(ev);
  }

  private async drive(input: Content, rt: Runtime): Promise<RunResult> {
    const usage = emptyUsage();
    let result = "";
    let turns = 0;
    let retries = 0;
    const finish = (stopReason: StopReason): RunResult => {
      const r = { result, stopReason, turns, usage: { ...usage } };
      this.record({ type: "done", ...r }, rt);
      return r;
    };

    this.record({ type: "user", content: input }, rt);

    for (;;) {
      if (rt.signal.aborted) return finish("interrupted");
      for (const content of rt.steers.splice(0)) this.record({ type: "user", content, steer: true }, rt);
      if (turns >= (this.options.maxTurns ?? 100)) return finish("max_turns");
      for (const n of this.notices.splice(0)) this.record({ type: "notice", ...n }, rt);
      turns++;

      let message: ModelMessage;
      try {
        message = await this.sample(rt);
        retries = 0;
      } catch (err) {
        if (rt.signal.aborted) return finish("interrupted");
        if ((err as { retryable?: boolean }).retryable && retries++ < 2) {
          rt.emit({ type: "retry", reason: err instanceof Error ? err.message : String(err) });
          turns--;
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
      if (calls.length === 0) {
        if (rt.steers.length && !rt.signal.aborted) continue; // the user added something; keep going
        return finish(message.stop_reason === "max_tokens" ? "max_tokens" : "end_turn");
      }
      await this.runTools(calls, message.stop_reason === "max_tokens", rt);
    }
  }

  /** One model turn: from the replay log if there is one, otherwise streamed from the API. */
  private async sample(rt: Runtime): Promise<ModelMessage> {
    const replayed = this.replayResponses.shift();
    if (replayed) {
      for (const b of replayed.content) if (b.type === "text") rt.emit({ type: "text", delta: b.text });
      return replayed;
    }
    return this.provider.sample(this.request(), { signal: rt.signal, emit: rt.emit });
  }

  /**
   * The system prompt and the tools are the same in every request of this agent; the messages only grow. So each
   * request starts with the previous one, byte for byte, and the provider's prompt cache keeps hitting. Anything
   * that changes mid-session reaches the model as a notice, never as an edit to what was already sent.
   */
  private request(): ModelRequest {
    return {
      model: this.model,
      system: this.system,
      messages: this.messages,
      tools: this.tools,
      maxTokens: this.options.maxTokens ?? 64000,
      effort: this.options.effort ?? ("high" as Effort),
      showThinking: this.options.showThinking !== false,
      fallbacks: this.options.fallbacks !== false,
    };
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
  private async authorize(call: ToolUseBlock, tool: Tool, rt: Runtime): Promise<{ allow: boolean; reason?: string } | null> {
    const gates = this.gates();
    if (!gates.length) return null;
    let ask = false;
    for (const gate of gates) {
      let answer: boolean | "ask";
      try {
        answer = gate === "ask" ? "ask" : await gate({ id: call.id, name: call.name, input: call.input }, tool, rt.signal);
      } catch {
        return { allow: false, reason: rt.signal.aborted ? "Cancelled: the user interrupted." : "Approval check failed." };
      }
      if (answer === "ask") ask = true;
      else if (answer !== true) return { allow: false };
    }
    if (!ask) return { allow: true };
    rt.emit({ type: "approval_request", id: call.id, name: call.name, input: call.input, permission: tool.permission });
    return new Promise((resolve) => {
      const onAbort = () => resolve({ allow: false, reason: "Cancelled: the user interrupted." });
      rt.signal.addEventListener("abort", onAbort, { once: true });
      rt.approvals.set(call.id, (d) => {
        rt.signal.removeEventListener("abort", onAbort);
        rt.approvals.delete(call.id);
        resolve(d);
      });
    });
  }

  /** Check, approve and run one turn's tool calls. Every call gets exactly one result. */
  private async runTools(calls: ToolUseBlock[], truncated: boolean, rt: Runtime): Promise<void> {
    const approved: { call: ToolUseBlock; tool: Tool }[] = [];
    const fail = (call: ToolUseBlock, output: string) =>
      this.record({ type: "tool_result", id: call.id, name: call.name, output, isError: true }, rt);

    for (const [i, call] of calls.entries()) {
      rt.emit({ type: "tool_call", id: call.id, name: call.name, input: call.input });
      const tool = this.toolMap.get(call.name);
      // A response cut off at max_tokens may end in a truncated tool input: never run it.
      if (truncated && i === calls.length - 1) fail(call, "Tool input was cut off at max_tokens. Retry with a smaller input.");
      else if (!tool) fail(call, `Unknown tool: ${call.name}`);
      else if (rt.signal.aborted) fail(call, "Cancelled: the user interrupted.");
      else {
        const invalid = validate(tool.inputSchema, call.input);
        if (invalid) {
          fail(call, `Invalid input: ${invalid}`);
          continue;
        }
        if (tool.permission !== "read" && !this.replayResults.has(call.id)) {
          const decision = await this.authorize(call, tool, rt);
          if (decision) {
            this.record({ type: "approval", id: call.id, allow: decision.allow, ...(decision.reason ? { reason: decision.reason } : {}) }, rt);
            if (!decision.allow) {
              fail(call, decision.reason ?? "Permission denied by the user. Don't retry it; ask how to proceed.");
              continue;
            }
          }
        }
        approved.push({ call, tool });
      }
    }

    const ctx: GatedContext = {
      exec: this.executor,
      signal: rt.signal,
      agent: rt.path,
      emit: rt.forward,
      attach: (send) => {
        rt.children.add(send);
        return () => rt.children.delete(send);
      },
      [GATES]: this.gates(),
    };
    gatesOf.set(ctx.attach, ctx[GATES]!);
    gatesOf.set(ctx.emit, ctx[GATES]!);
    const exec = async ({ call, tool }: (typeof approved)[number]) => {
      const replayed = this.replayResults.get(call.id);
      if (replayed) return this.record(structuredClone(replayed), rt);
      let output: ToolOutput;
      let isError = false;
      try {
        output = checkOutput(await tool.run(call.input, ctx));
      } catch (err) {
        isError = true;
        const msg = err instanceof Error ? err.message : String(err);
        output = err instanceof ToolError ? msg : `Tool failed: ${msg}`;
      }
      this.record({ type: "tool_result", id: call.id, name: call.name, output, isError }, rt);
    };

    // Read-only tools (including read-only sub-agents) run in parallel; anything with side effects runs in order.
    if (approved.every((a) => a.tool.permission === "read")) await Promise.all(approved.map(exec));
    else for (const a of approved) await exec(a);
  }
}
