// The Pure Agent kernel: one loop. Sample a model turn, run its tool calls, record everything, repeat.
// Inputs (steer / approve / interrupt) are applied at turn boundaries. No UI, no global state.
import Anthropic from "@anthropic-ai/sdk";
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
  type MessageParam,
  type ModelMessage,
  type Run,
  type RunResult,
  type StopReason,
  type Tool,
  type ToolContext,
  type Usage,
} from "./types.js";
import { validate } from "./validate.js";

export const DEFAULT_MODEL = "claude-opus-5-5";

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
  client?: Anthropic;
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
  private readonly client: Anthropic;
  private readonly toolMap: Map<string, Tool>;
  private readonly system: string;
  private readonly entries: LogEvent[];
  private readonly messages: MessageParam[];
  private readonly replayResponses: ModelMessage[];
  private readonly replayResults: Map<string, Extract<LogEvent, { type: "tool_result" }>>;
  private running = false;

  constructor(options: AgentOptions = {}) {
    this.options = options;
    this.name = options.name ?? "agent";
    this.model = options.model ?? DEFAULT_MODEL;
    this.tools = options.tools ?? coreTools;
    this.toolMap = new Map(this.tools.map((t) => [t.name, t]));
    if (this.toolMap.size !== this.tools.length) throw new Error("Tool names must be unique");
    this.executor = options.executor ?? new LocalExecutor(options.cwd);
    this.client = options.client ?? new Anthropic();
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
  get history(): MessageParam[] {
    return structuredClone(this.messages);
  }

  /** Clear the log (and with it the conversation). */
  reset(): void {
    if (this.running) throw new Error("Cannot reset a running agent.");
    this.entries.length = 0;
    this.messages.length = 0;
  }

  /** A new agent with the same configuration and an empty log. */
  fork(overrides: AgentOptions = {}): Agent {
    return new Agent({ ...this.options, client: this.client, executor: this.executor, log: undefined, replay: undefined, ...overrides });
  }

  /**
   * Expose this agent as a tool. Each call runs a fresh fork (calls are independent and
   * run in parallel); its events are forwarded into the caller's stream under a nested path.
   */
  asTool(opts: { name: string; description: string }): Tool<{ task: string }> {
    let calls = 0;
    return {
      name: opts.name,
      description: opts.description,
      permission: "read",
      inputSchema: {
        type: "object",
        properties: { task: { type: "string", description: "The complete task, with all the context it needs." } },
        required: ["task"],
      },
      run: async ({ task }, ctx) => {
        const run = this.fork().stream(task, { signal: ctx.signal, path: `${ctx.agent}/${opts.name}#${++calls}` });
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

      const calls = message.content.filter((b): b is Anthropic.Beta.BetaToolUseBlock => b.type === "tool_use");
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
    let started = false;
    try {
      const stream = this.client.beta.messages.stream(this.request(), { signal: rt.signal });
      for await (const ev of stream) {
        started = true;
        if (ev.type !== "content_block_delta") continue;
        if (ev.delta.type === "text_delta") rt.emit({ type: "text", delta: ev.delta.text });
        else if (ev.delta.type === "thinking_delta" && ev.delta.thinking) rt.emit({ type: "thinking", delta: ev.delta.thinking });
      }
      return await stream.finalMessage();
    } catch (err) {
      // API errors and failures before the stream starts (credentials, config) are final.
      // A failure mid-stream is usually a streamed tool input that could not be parsed: retry the turn.
      if (started && !(err instanceof Anthropic.APIError)) Object.assign(err as object, { retryable: true });
      throw err;
    }
  }

  private request() {
    const display = this.options.showThinking === false ? "omitted" : "summarized";
    return {
      model: this.model,
      max_tokens: this.options.maxTokens ?? 64000,
      system: this.system,
      messages: this.messages,
      ...(this.tools.length
        ? {
            tools: this.tools.map((t) => ({
              name: t.name,
              description: t.description,
              input_schema: { ...t.inputSchema, type: "object" as const },
              eager_input_streaming: true, // large inputs (file contents) stream as they are generated
            })),
          }
        : {}),
      thinking: { type: "adaptive" as const, display: display as "omitted" | "summarized" },
      output_config: { effort: this.options.effort ?? ("high" as Effort) },
      cache_control: { type: "ephemeral" as const },
      ...(this.options.fallbacks === false ? {} : { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const }),
    };
  }

  /** Decide whether a write/exec call may run. null = no gate configured (allowed, not logged). */
  private async authorize(call: Anthropic.Beta.BetaToolUseBlock, tool: Tool, rt: Runtime): Promise<{ allow: boolean; reason?: string } | null> {
    const gate = this.options.canUseTool;
    if (!gate) return null;
    let answer: boolean | "ask";
    try {
      answer = gate === "ask" ? "ask" : await gate({ id: call.id, name: call.name, input: call.input }, tool, rt.signal);
    } catch {
      return { allow: false, reason: rt.signal.aborted ? "Cancelled: the user interrupted." : "Approval check failed." };
    }
    if (answer !== "ask") return { allow: answer === true };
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
  private async runTools(calls: Anthropic.Beta.BetaToolUseBlock[], truncated: boolean, rt: Runtime): Promise<void> {
    const approved: { call: Anthropic.Beta.BetaToolUseBlock; tool: Tool }[] = [];
    const fail = (call: Anthropic.Beta.BetaToolUseBlock, output: string) =>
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

    const ctx: ToolContext = {
      exec: this.executor,
      signal: rt.signal,
      agent: rt.path,
      emit: rt.forward,
      attach: (send) => {
        rt.children.add(send);
        return () => rt.children.delete(send);
      },
    };
    const exec = async ({ call, tool }: (typeof approved)[number]) => {
      const replayed = this.replayResults.get(call.id);
      if (replayed) return this.record(structuredClone(replayed), rt);
      let output: string;
      let isError = false;
      try {
        output = await tool.run(call.input, ctx);
      } catch (err) {
        isError = true;
        const msg = err instanceof Error ? err.message : String(err);
        output = err instanceof ToolError ? msg : `Tool failed: ${msg}`;
      }
      this.record({ type: "tool_result", id: call.id, name: call.name, output, isError }, rt);
    };

    // Read-only tools (including sub-agents) run in parallel; anything with side effects runs in order.
    if (approved.every((a) => a.tool.permission === "read")) await Promise.all(approved.map(exec));
    else for (const a of approved) await exec(a);
  }
}
