// Runs the tool calls of a model response: checks each one (its input, the PreToolUse hooks, the permission gates),
// runs those that may run, and logs a result for every call.
import { brokenArguments, type ToolUseBlock } from "@pure-agent/ai";
import { asker } from "./ask.js";
import { authorize, type Gate } from "./gates.js";
import { startOf } from "./cut.js";
import type { Hook, HookInput } from "./hooks.js";
import { outputText } from "./log.js";
import type { AgentOptions } from "./options.js";
import type { Replay } from "./replay.js";
import type { Runtime } from "./runtime.js";
import { handDown, nestingError } from "./sub-agent.js";
import { ToolError, type Executor, type Tool, type ToolContext, type ToolOutput } from "./types.js";
import { validate } from "./validate.js";

/** A tool's output as logged: text, or text and image blocks. Anything else is the tool's bug. */
function checkOutput(out: ToolOutput): ToolOutput {
  if (typeof out === "string") return out;
  if (!Array.isArray(out) || !out.every((b) => b?.type === "text" || b?.type === "image"))
    throw new Error("the tool returned something other than text or text and image blocks");
  return out.length ? out : "";
}

/** Characters of live output shown per call: a command that prints without end must not flood whoever reads the events. */
const LIVE_OUTPUT_MAX = 1_000_000;

/** What a tool runner uses of its agent. */
export interface ToolHost {
  readonly tools: ReadonlyMap<string, Tool>;
  readonly executor: Executor;
  /** Read when used, like every other option. */
  readonly options: Pick<AgentOptions, "askUser" | "deferred">;
  /** The recorded log that stands in for the tools, if the agent replays one. */
  readonly replay?: Replay;
  /** The agent's gates and hooks, those of the agents above it first. */
  gates(): readonly Gate[];
  hooks(): readonly Hook[];
}

/** Waits for work of the app, but not longer than until the signal aborts. Throws what the work throws before that. */
function orAborted(work: Promise<void>, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => resolve();
    if (signal.aborted) stop(); // the work itself may have caused it
    signal.addEventListener("abort", stop, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** Runs one agent's tool calls. */
export class ToolRunner {
  constructor(private readonly host: ToolHost) {}

  /** Run a response's tool calls. Returns why a hook stopped the run, if one did. */
  async run(calls: ToolUseBlock[], truncated: boolean, rt: Runtime): Promise<string | undefined> {
    const approved: { call: ToolUseBlock; tool: Tool; check?: () => Promise<boolean> }[] = [];
    let stop: string | undefined;
    const post = async (call: ToolUseBlock, tool: Tool | undefined, output: string, isError: boolean, refused?: HookInput["refused"]) => {
      const out = await rt.fire(
        {
          event: isError ? "PostToolUseFailure" : "PostToolUse",
          call: { id: rt.ids.of(call.id), name: call.name, input: call.input },
          ...(tool ? { tool: { name: tool.name, permission: tool.permission } } : {}),
          output,
          ...(refused ? { refused } : {}),
        },
        { id: call.id },
      );
      for (const r of out.records) rt.record(r);
      stop ??= out.stop;
    };
    /** A call that does not run: its error result, then (unless the run was interrupted) PostToolUseFailure. */
    const fail = async (call: ToolUseBlock, output: string, refused?: HookInput["refused"], tool?: Tool) => {
      rt.record({ type: "tool_result", id: call.id, name: call.name, output, isError: true });
      if (refused !== "denied") this.host.replay?.dropRejection(call.id, call.name, output);
      if (refused && !rt.signal.aborted) await post(call, tool, output, true, refused);
    };
    const approve = async (call: ToolUseBlock, tool: Tool, ask?: string) => {
      const decision = await authorize(this.host.gates(), call, tool, rt, ask);
      if (!decision) return true;
      rt.record({ type: "approval", id: call.id, allow: decision.allow, ...(decision.reason ? { reason: decision.reason } : {}) });
      if (decision.allow) return true;
      rt.denied.push({ id: call.id, name: call.name });
      await fail(call, decision.reason ?? "Permission denied by the user. Don't retry it; ask how to proceed.", "denied", tool);
      return false;
    };

    for (let [i, call] of calls.entries()) {
      // A response cut off at max_tokens may end in a truncated tool input: never run it.
      const cut = truncated && i === calls.length - 1;
      let tool = this.host.tools.get(call.name);
      let unknown = `Unknown tool: ${call.name}`;
      // tool_call stands for the deferred tool it names: everything below sees that tool and its arguments.
      if (!cut && tool && call.name === "tool_call" && this.host.options.deferred && !validate(tool.inputSchema, call.input)) {
        const { name, arguments: args } = call.input as { name: string; arguments?: unknown };
        tool = this.host.options.deferred.get(name);
        unknown = `Unknown deferred tool: ${name}. tool_search finds the available ones.`;
        call = { ...call, name: tool?.name ?? name, input: args ?? {} };
      }
      rt.emit({ type: "tool_call", id: call.id, name: call.name, input: call.input });
      if (cut) await fail(call, "Tool input was cut off at max_tokens. Retry with a smaller input.", "cut", tool);
      else if (!tool) await fail(call, unknown, "unknown");
      else if (rt.signal.aborted) await fail(call, "Cancelled: the user interrupted.");
      else {
        // Told as it is: "input.path is required" would be news to a model that did send a path.
        const broken = brokenArguments(call.input);
        const invalid = broken ? `the arguments are not valid JSON (${broken}). Send the call again.` : validate(tool.inputSchema, call.input);
        if (invalid) {
          await fail(call, `Invalid input: ${invalid}`, "invalid", tool);
          continue;
        }
        const pre = await rt.fire(
          {
            event: "PreToolUse",
            call: { id: rt.ids.of(call.id), name: call.name, input: call.input },
            tool: { name: tool.name, permission: tool.permission },
          },
          { id: call.id, check: (input) => validate(tool.inputSchema, input) },
        );
        for (const r of pre.records) rt.record(r);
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
        const hasReplayed = this.host.replay?.hasResult(call.id) ?? false;
        const check = tool.permission !== "read" || pre.ask ? () => approve(call, tool, pre.ask) : undefined;
        if (check && !hasReplayed && !(await check())) continue;
        approved.push({ call, tool, check: hasReplayed ? check : undefined });
      }
    }

    const batch = approved.map((a) => ({ ...a, replayed: this.host.replay?.takeResult(a.call.id, a.call.name) }));
    const base: ToolContext = {
      exec: this.host.executor,
      signal: rt.signal,
      agent: rt.path,
      emit: rt.forward,
      attach: (send) => {
        rt.children.add(send);
        return () => rt.children.delete(send);
      },
      depth: rt.depth,
      background: rt.background() !== undefined,
    };
    const { depth, maxDepth, limiter } = rt;
    const ctx = handDown(base, this.host.gates(), this.host.hooks(), { depth, maxDepth, limiter, report: (c) => rt.childRuns.push(c) });
    /** ToolContext.output for one call: tool_output events until its result is in. */
    const finished = new Set<string>();
    const outputFor = (callId: string) => {
      const show = (delta: string) => rt.emit({ type: "tool_output", id: callId, delta });
      let left = LIVE_OUTPUT_MAX;
      return (text: string) => {
        if (!text || left <= 0 || finished.has(callId)) return;
        show(startOf(text, left));
        left -= text.length;
        if (left <= 0) show(`\n[live output stops here, after ${LIVE_OUTPUT_MAX.toLocaleString("en-US")} characters; the call goes on]\n`);
      };
    };
    /** Why the calls that are left do not run, if they may change something (ToolContext.holdRest). */
    let held: string | undefined;
    const exec = async ({ call, tool, replayed, check }: (typeof batch)[number]) => {
      if (!replayed && rt.signal.aborted) {
        rt.record({ type: "tool_result", id: call.id, name: call.name, output: "Cancelled: the user interrupted.", isError: true });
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
          const own = { ask: asker(call.id, rt, this.host.options), output: outputFor(call.id), holdRest: (why: string) => void (held ??= why) };
          output = checkOutput(await tool.run(call.input, { ...ctx, ...own }));
        } catch (err) {
          isError = true;
          const msg = err instanceof Error ? err.message : String(err);
          output = err instanceof ToolError ? msg : `Tool failed: ${msg}`;
        }
      finished.add(call.id);
      rt.record({ type: "tool_result", id: call.id, name: call.name, output, isError });
      await post(call, tool, outputText(output), isError);
    };

    /** Lets the app do its part before the calls `now` start; `later` are those behind them. */
    const before = async (now: typeof batch, later: typeof batch) => {
      const starting = now.flatMap((a) => (a.replayed ? [] : [a.tool]));
      const { beforeTools } = rt;
      if (!beforeTools || !starting.length || rt.signal.aborted) return;
      try {
        await orAborted((async () => beforeTools(starting))(), rt.signal);
      } catch (err) {
        // The run ends with this error. Every call needs a result all the same, or the conversation can't go on.
        for (const { call, replayed } of [...now, ...later])
          if (replayed) rt.record({ ...replayed, type: "tool_result", id: call.id, name: call.name });
          else await fail(call, "Not run: the app failed before this call started.");
        throw err;
      }
    };
    // In order, but neighbouring calls of "read" tools run together. Sub-agents are among them, whatever they do: what they
    // change is not awaited by the call beside them.
    const onlyReads = (i: number) => i < batch.length && batch[i].tool.permission === "read" && !batch[i].tool.mayChange;
    for (let at = 0, end = 0; at < batch.length; at = end) {
      end = at + 1;
      if (onlyReads(at)) while (onlyReads(end)) end++;
      const now: typeof batch = [];
      for (const a of batch.slice(at, end))
        if (held !== undefined && !a.replayed && !rt.signal.aborted && (a.tool.permission !== "read" || a.tool.mayChange || a.tool.spawns))
          await fail(a.call, held);
        else now.push(a);
      await before(now, batch.slice(end));
      await Promise.all(now.map(exec));
    }
    return stop;
  }
}
