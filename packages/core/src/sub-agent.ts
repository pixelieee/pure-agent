// Sub-agents: an agent run as a tool (Agent.asTool), how deep and how many at once, and what a tool call hands down to
// the agent it starts: the gates and hooks of the agents above it, and its place in their tree.
import { endOf } from "./cut.js";
import type { Gate } from "./gates.js";
import type { Hook } from "./hooks.js";
import type { AgentOptions, StreamOptions } from "./options.js";
import {
  ToolError,
  type AgentEvent,
  type LogEvent,
  type ModelResponse,
  type Permission,
  type Run,
  type RunResult,
  type Tool,
  type ToolContext,
  type UsageOrigin,
} from "./types.js";
import { emptyUsage, spentBy } from "./usage.js";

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
/** Where an agent stands in a tree of agents: 0 for the top level; and the tree's limits (see AgentOptions.maxDepth). */
export interface Nesting {
  depth: number;
  maxDepth: number;
  limiter: Limiter;
}
/** The same for a tool call of that agent, and where the sub-agents it starts are counted. */
interface SpawnScope extends Nesting {
  report(child: NonNullable<RunResult["children"]>[number]): void;
}
type GatedContext = ToolContext & { [GATES]?: readonly Gate[]; [HOOKS]?: readonly Hook[]; [SPAWN]?: SpawnScope };
const scopeOf = new WeakMap<object, SpawnScope>();
const gatesOf = new WeakMap<object, readonly Gate[]>();
const hooksOf = new WeakMap<object, readonly Hook[]>();
const callerScope = (ctx: ToolContext): SpawnScope | undefined => (ctx as GatedContext)[SPAWN] ?? scopeOf.get(ctx.attach) ?? scopeOf.get(ctx.emit);
const callerHooks = (ctx: ToolContext): readonly Hook[] => (ctx as GatedContext)[HOOKS] ?? hooksOf.get(ctx.attach) ?? hooksOf.get(ctx.emit) ?? [];
/*
 * `?? []`: no caller gates found. That is right for a top-level call, but it is also what a wrapper
 * gets if it rebuilds the context and replaces both `attach` and `emit`: the caller's gates are then
 * lost and the sub-agent runs under its own gate only. This is a known, documented gap.
 * Separately, a copied tool (`{ ...tool }`) evaluates asTool()'s `permission` getter once, so the
 * copy keeps that permission even if tools are added to the agent later.
 */
const callerGates = (ctx: ToolContext): readonly Gate[] => (ctx as GatedContext)[GATES] ?? gatesOf.get(ctx.attach) ?? gatesOf.get(ctx.emit) ?? [];

/** The context of a run's tool calls, with what they hand down to the agents they start on it. */
export function handDown(base: ToolContext, gates: readonly Gate[], hooks: readonly Hook[], scope: SpawnScope): ToolContext {
  const ctx: GatedContext = { ...base, [GATES]: gates, [HOOKS]: hooks, [SPAWN]: scope };
  scopeOf.set(ctx.attach, scope);
  scopeOf.set(ctx.emit, scope);
  gatesOf.set(ctx.attach, gates);
  gatesOf.set(ctx.emit, gates);
  hooksOf.set(ctx.attach, hooks);
  hooksOf.set(ctx.emit, hooks);
  return ctx;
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

/** The limits of a tree of agents, from the options of its top level. */
export function treeLimits(options: Pick<AgentOptions, "maxDepth" | "maxConcurrent">): Omit<Nesting, "depth"> {
  return { maxDepth: limit(options.maxDepth, 1, 0), limiter: new Limiter(limit(options.maxConcurrent, 4, 1)) };
}

/** Why an agent at `depth` can't start another. */
export const nestingError = (depth: number, max: number) =>
  `Nesting limit reached (depth ${depth} of ${max}): a sub-agent can't start another. Do this task with your own tools.`;

/** The highest permission among `tools`; a missing or unknown permission counts as "exec". */
function highest(tools: readonly Tool[]): Permission {
  let max: Permission = "read";
  for (const t of tools) {
    if (t.permission === "write") max = "write";
    else if (t.permission !== "read") return "exec";
  }
  return max;
}

/** What a sub-agent takes from the call that started it. */
export interface Caller {
  gates: readonly Gate[];
  hooks: readonly Hook[];
  nesting: Nesting;
}

/** How an agent looks as a tool. */
export interface AsToolOptions {
  name: string;
  description: string;
  /**
   * The number of the run that starts, for its path (`agent/<name>#<number>`). By default the tool counts its own runs from
   * 1; give one count to the tools that take each other's place under one name, so that no two runs have the same path.
   */
  count?: () => number;
}

/** What agentTool() uses of the agent it runs. */
export interface SubAgentHost {
  readonly tools: readonly Tool[];
  /** Read when used, like every other option. */
  readonly options: Pick<AgentOptions, "maxDepth" | "maxConcurrent" | "maxResultChars">;
  /** A fresh fork for one call, under its caller. */
  fork(overrides: Pick<AgentOptions, "tools">, caller: Caller): { stream(task: string, opts: StreamOptions): Run; readonly log: LogEvent[] };
}

/** The tool that runs an agent (see Agent.asTool). */
export function agentTool(host: SubAgentHost, opts: AsToolOptions): Tool<{ task: string }> {
  let calls = 0;
  const count = opts.count ?? (() => ++calls);
  const { tools } = host;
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
      const scope = callerScope(ctx);
      const depth = (scope?.depth ?? ctx.depth ?? 0) + 1;
      const { maxDepth, limiter } = scope ?? treeLimits(host.options);
      if (depth > maxDepth) throw new ToolError(nestingError(depth - 1, maxDepth));
      // Only the top level's sub-agents take a slot: one waiting on its own child would otherwise hold it forever.
      const release = depth === 1 ? await limiter.acquire(ctx.signal) : () => {};
      const path = `${ctx.agent}/${opts.name}#${count()}`;
      const event = (e: AgentEvent) => ctx.emit({ seq: 0, agent: path, time: Date.now(), event: e });
      let detach = () => {};
      try {
        const caller = { gates: callerGates(ctx), hooks: callerHooks(ctx), nesting: { depth, maxDepth, limiter } };
        const worker = host.fork(depth >= maxDepth ? { tools: tools.filter((t) => !t.spawns) } : {}, caller);
        const run = worker.stream(task, { signal: ctx.signal, path });
        detach = ctx.attach((input) => run.send(input));
        event({ type: "subagent_start", path, depth, role: opts.name });
        // What the run has used so far, its own sub-agents' included: what a failed run still cost.
        const spent = emptyUsage();
        let last: ModelResponse | undefined;
        const origin = (): UsageOrigin => (last ? { provider: last.provider, model: last.message.model, time: Date.now() } : {});
        let r: RunResult;
        try {
          for await (const env of run) {
            spentBy(env.event, spent);
            if (env.event.type === "model_response" && env.agent === path) last = env.event;
            ctx.emit(env);
          }
          r = await run.result;
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          scope?.report({ path, usage: spent, stopReason: "error", error, ...origin() });
          event({ type: "subagent_end", path, stopReason: "error", usage: spent, error });
          throw err;
        }
        scope?.report({ path, usage: r.usage, stopReason: r.stopReason, ...origin() });
        event({ type: "subagent_end", path, stopReason: r.stopReason, usage: r.usage });
        const max = limit(host.options.maxResultChars, 32_000, 100);
        const fit = (s: string) =>
          s.length <= max ? s : `[cut: the last ${max} of ${s.length} characters; the whole run is under ${path} in the log]\n${endOf(s, max)}`;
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
