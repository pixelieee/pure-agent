// The loop of a run: sample a model turn, run its tool calls, log everything, repeat until the model is done or a limit is
// reached. Inputs (steer / approve / interrupt) are applied at turn boundaries.
import { ContextOverflowError, isContextOverflow, type ToolUseBlock } from "@pure-agent/ai";
import { stopBackground, stopTime, waitForBackground } from "./background.js";
import type { CompactionRecord } from "./compaction.js";
import type { CompactionRun, Compactor } from "./compactor.js";
import { HOOK_LIMITS, type HookRecord } from "./hooks.js";
import type { AgentOptions } from "./options.js";
import { killsDone } from "./process-tree.js";
import type { Replay } from "./replay.js";
import { pause, TurnRetries } from "./retry.js";
import type { Runtime } from "./runtime.js";
import type { ToolRunner } from "./tool-runner.js";
import type { Content, LogEvent, ModelResponse, RunResult, StopReason, Usage } from "./types.js";
import { addUsage, emptyUsage, usageOf } from "./usage.js";

/** The tool a run with `output` ends with. */
export const STRUCTURED_OUTPUT = "structured_output";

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

/** So many `pause_turn` answers in a row end the run as failed: an endpoint that gives nothing else would be asked for ever. */
const MAX_PAUSES = 20;

/** What the agent keeps for the loop from one run to the next. */
export interface LoopState {
  /** Whether SessionStart has fired (and SessionEnd is due). */
  started: boolean;
  /** Whether the log came from an earlier session. */
  resumed: boolean;
  /** The structured_output input the tool accepted in this run. */
  accepted?: { value: unknown };
}

/** What the loop uses of its agent. */
export interface LoopHost {
  /** Read when used, like every other option. */
  readonly options: Pick<AgentOptions, "compaction" | "limitNotices" | "maxTurns" | "output" | "stopHookCap" | "timeout">;
  readonly log: readonly LogEvent[];
  readonly state: LoopState;
  /** The recorded log that stands in for the model, files, tools and hooks, if the agent replays one. */
  readonly replay?: Replay;
  readonly compactor: Compactor;
  readonly toolRunner: ToolRunner;
  /** At the start of a run: log the instruction files on the first, what changed in them on a later one. */
  loadInstructions(rt: Runtime): Promise<void> | undefined;
  /** Before each model turn: log what the model has to be told (deferred tools, background reports, notices). */
  logNews(rt: Runtime): void;
  /** One model turn. */
  sample(rt: Runtime, toolChoice?: "none"): Promise<ModelResponse>;
  /** What the compactor needs of a run. */
  compactionRun(rt: Runtime): CompactionRun;
  /** In a replay, apply a compaction recorded at this point, with the events around it. */
  replayCompaction(rt: Runtime): CompactionRecord | undefined;
}

/** Runs one agent's tasks, one at a time. */
export class Loop {
  constructor(private readonly host: LoopHost) {}

  /** Run a task to its end. Rejects when the run fails; the caller logs that. */
  async run(input: Content, rt: Runtime): Promise<RunResult> {
    const { state } = this.host;
    const usage = emptyUsage();
    const add = (u: Usage) => addUsage(u, usage);
    let result = "";
    let turns = 0;
    /** AgentOptions.output: the accepted value, invalid answers so far, and whether a text turn was reminded. */
    const output = this.host.options.output;
    let structured: { value: unknown } | undefined;
    let invalidOutputs = 0;
    let nudged = false;
    let retries = new TurnRetries();
    /** This model turn was already compacted for an overflow; a second one fails the run. */
    let overflowed = false;
    /** The last response hit the context window: compact before the next request. */
    let compactNext = false;
    const compacting = this.host.compactionRun(rt);
    this.host.replayCompaction(rt);
    const finish = async (stop: StopReason): Promise<RunResult> => {
      const stopReason = stop === "interrupted" && rt.timedOut ? "timeout" : stop;
      await stopBackground(rt);
      await killsDone(); // above all of hooks: a stopped one does not hold up the run until here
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
      rt.record({ type: "done", ...r });
      return r.denied ? { ...r, denied: r.denied.map((d) => ({ ...d, id: rt.ids.of(d.id) })) } : r;
    };
    /** Stopped while an answer came in: what was already on screen stays in the conversation, as the next prompt may be about it. */
    const stopMidAnswer = (): Promise<RunResult> => {
      const text = rt.saying.trimEnd();
      if (text) {
        rt.record({ type: "partial_response", text });
        const content = rt.timedOut ? "The time limit cut your answer off here." : "Your answer was interrupted here.";
        rt.record({ type: "notice", content, source: "interrupt" });
      }
      return finish("interrupted");
    };

    // Session and prompt hooks: the top-level agent only. A refused prompt never reaches the model or the log.
    const prelude: HookRecord[] = [];
    const promptId = () => `prompt:${this.host.log.filter((e) => e.type === "user").length}`;
    /** Told apart from a prompt's: a refused one is no user event, and the next prompt would have its id. */
    const steerId = () => `steer:${this.host.log.filter((e) => (e.type === "user" ? e.steer : e.type === "hook" && e.steer && e.block)).length}`;
    if (!rt.nested) {
      if (!state.started) {
        const source = state.resumed ? "resume" : "startup";
        prelude.push(...(await rt.fire({ event: "SessionStart", source }, { id: "session" })).records);
        // Interrupted before any of them gave context: the next run starts the session, and they all run again.
        state.started = !rt.signal.aborted || prelude.some((r) => r.context !== undefined);
      }
      const submit = await rt.fire({ event: "UserPromptSubmit", prompt: input }, { id: promptId() });
      prelude.push(...submit.records);
      if (submit.block || rt.signal.aborted) {
        for (const r of prelude) rt.record(r);
        return finish(rt.signal.aborted ? "interrupted" : "blocked");
      }
    }
    rt.record({ type: "user", content: input });
    await this.host.loadInstructions(rt);
    for (const r of prelude) rt.record(r);
    let stopBlocks = 0;
    let pauses = 0;
    const maxTurns = this.host.options.maxTurns ?? Number.POSITIVE_INFINITY;
    const timeout = this.host.replay ? undefined : this.host.options.timeout;
    const started = Date.now();
    const limits = this.host.options.limitNotices === true && !rt.nested;
    const most = [...(Number.isFinite(maxTurns) ? [`${maxTurns} model turns`] : []), ...(timeout === undefined ? [] : [spell(timeout)])];
    if (limits && most.length) {
      const content = `This task may use up to ${most.join(" and ")}. At the limit you get one last turn without tools, to say what was done and what remains.`;
      rt.record({ type: "notice", content, source: "limits" });
    }
    /** The last turn: no tools, then the run ends for this reason. */
    let wrapUp: "max_turns" | "timeout" | undefined;
    /** When the last turn is due for time, and when to stop the background work before it: waiting for that ends then. */
    const lastTurnAt = limits && timeout !== undefined ? started + 0.9 * timeout : undefined;
    const stopWorkAt = lastTurnAt === undefined ? undefined : lastTurnAt - stopTime(timeout!);
    const timeIsUp = () => {
      const background = rt.background();
      const at = background && background.active !== false ? stopWorkAt : lastTurnAt;
      return at !== undefined && Date.now() >= at;
    };
    /** Whether a message of the user's waits that the run can still take: not after its last turn, as nothing would answer it. */
    const canTake = () => rt.steers.length > 0 && turns < maxTurns && !rt.signal.aborted;
    /** What the user added since the last turn becomes part of the conversation, unless a hook refuses it. Whether any did. */
    const takeSteers = async (): Promise<boolean> => {
      let took = false;
      while (canTake()) {
        const { content, by } = rt.steers[0]!;
        const submit = rt.nested ? { records: [] } : await rt.fire({ event: "UserPromptSubmit", prompt: content, steer: true }, { id: steerId() });
        // Interrupted meanwhile: it was not taken, and the app may send it again.
        if (rt.signal.aborted) break;
        // What came in beside the run goes first: the user's words are the last that the model reads, so they are not lost in it.
        if (!submit.block) this.host.logNews(rt);
        rt.steers.shift();
        if (!submit.block) {
          rt.record({ type: "user", content, steer: true, ...(by === undefined ? {} : { by }) });
          took = true;
        }
        // What a hook adds to a message is left out with it.
        const said = submit.block ? submit.records.filter((r) => r.block || r.context === undefined) : submit.records;
        for (const { context, ...r } of said) rt.record(submit.block || context === undefined ? r : { ...r, context });
      }
      return took;
    };
    /** The model ended its turn: whether there is something to go on with, now or from the work beside the run. */
    const moreToDo = async (): Promise<boolean> => {
      for (;;) {
        if (await takeSteers()) return true;
        if (canTake()) continue; // it came just now, and nothing would end the wait for it
        if (!(await waitForBackground(rt, stopWorkAt))) return false;
        if (!canTake()) return true;
      }
    };
    /** The provider refused tool_choice "none" on the last turn: send it without. */
    let noChoice = false;

    for (;;) {
      if (rt.signal.aborted) return finish("interrupted");
      await takeSteers();
      if (rt.signal.aborted) return finish("interrupted");
      if (turns >= maxTurns) return finish("max_turns");
      this.host.logNews(rt);
      rt.lastTurn = turns + 1 >= maxTurns; // from here on no message is taken, also not one that comes while it compacts
      this.host.replayCompaction(rt);
      if (compactNext && this.host.options.compaction !== false && !this.host.replay) {
        compactNext = false;
        // Fail open: if this does not help, the next request overflows and recovery tries once more.
        const out = await this.host.compactor.compact("overflow", compacting);
        if (typeof out !== "string" && out.usage) add(out.usage);
        if (rt.signal.aborted) return finish("interrupted");
      }
      if (await this.host.compactor.auto(compacting, add)) return finish("interrupted");
      if (limits && !wrapUp && (turns + 1 >= maxTurns || timeIsUp())) {
        wrapUp = turns + 1 >= maxTurns ? "max_turns" : "timeout";
        // What works beside the run ends first, so that the last turn knows how far it came. The turn's own time is not used for it.
        const stopped = await stopBackground(rt, lastTurnAt === undefined ? undefined : lastTurnAt - Date.now());
        await takeSteers();
        if (rt.signal.aborted) return finish("interrupted");
        const why = wrapUp === "max_turns" ? "the turn limit is reached" : "the time limit is near";
        const open = stopped ? "" : " Some of the work beside you has not stopped yet, and its report is missing here: say so.";
        const content = `This is the last turn: ${why}, and tools are unavailable.${open} Reply with what was done and what remains.`;
        rt.record({ type: "notice", content, source: "limits" });
      }
      turns++;

      let response: ModelResponse;
      try {
        response = await this.host.sample(rt, wrapUp && !noChoice ? "none" : undefined);
        retries = new TurnRetries();
        overflowed = false;
      } catch (err) {
        if (rt.signal.aborted) return stopMidAnswer();
        // An endpoint that does not take tool_choice "none": the last turn goes without it (the notice still says so).
        if (wrapUp && !noChoice && (err as { status?: number }).status === 400 && !isContextOverflow(err)) {
          noChoice = true;
          turns--;
          continue;
        }
        // Too large for the context window: compact once, then send the turn again.
        if (isContextOverflow(err) && this.host.options.compaction !== false && !this.host.replay) {
          if (overflowed) throw tooLong(err, "it still did not fit after compacting the conversation");
          overflowed = true;
          const out = await this.host.compactor.compact("overflow", compacting, { overflow: err });
          if (typeof out !== "string" && out.usage) add(out.usage);
          if (rt.signal.aborted) return finish("interrupted");
          if (typeof out === "string") throw tooLong(err, `a PreCompact hook refused to compact: ${out}`);
          if (!out.ok) throw tooLong(err, `compacting failed: ${out.error}`);
          turns--;
          continue;
        }
        const wait = retries.next(err);
        if (wait !== undefined) {
          rt.record({ type: "retry", reason: err instanceof Error ? err.message : String(err), time: Date.now() });
          turns--;
          await pause(wait, rt.signal);
          if (rt.signal.aborted) return finish("interrupted"); // that answer is given up already
          continue;
        }
        throw err;
      }

      const { message } = response;
      add(usageOf(message));
      for (const block of message.content) {
        const b = block as { type: string; from?: { model?: string }; to?: { model?: string } };
        if (b.type === "fallback") rt.emit({ type: "fallback", from: b.from?.model ?? "?", to: b.to?.model ?? "?" });
      }

      rt.record(response);
      if (message.stop_reason === "refusal") return finish("refusal");
      const text = message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
      if (text) result = text;
      if (message.stop_reason !== "pause_turn") pauses = 0;
      else if (++pauses < MAX_PAUSES) continue;
      else throw new Error(`the model paused its answer ${MAX_PAUSES} times in a row without an end`);

      const calls = message.content.filter((b): b is ToolUseBlock => b.type === "tool_use");
      if (wrapUp) {
        // The last turn: a call made anyway is answered, never run, so the log stays whole.
        const why = wrapUp === "max_turns" ? "the turn limit was reached" : "the time limit was reached";
        for (const c of calls) rt.record({ type: "tool_result", id: c.id, name: c.name, output: `Not run: ${why}.`, isError: true });
        return finish(wrapUp);
      }
      // With an output schema: the run ends with a valid structured_output call, made on its own.
      const asked = output ? calls.filter((c) => c.name === STRUCTURED_OUTPUT) : [];
      let run = calls;
      if (asked.length && calls.length > 1) {
        const why = "Call structured_output on its own, in a turn of its own, once the other tools are done.";
        for (const c of asked) {
          rt.record({ type: "tool_result", id: c.id, name: c.name, output: why, isError: true });
          this.host.replay?.dropRejection(c.id, c.name, why);
        }
        run = calls.filter((c) => c.name !== STRUCTURED_OUTPUT);
        invalidOutputs++;
      }
      if (message.stop_reason === "model_context_window_exceeded") compactNext = true;
      if (calls.length === 0 && (await takeSteers())) continue; // the user added something; keep going
      if (output && calls.length === 0 && message.stop_reason !== "max_tokens") {
        if (await moreToDo()) continue;
        if (rt.signal.aborted) return finish("interrupted");
        if (nudged) return finish("output_invalid");
        nudged = true;
        rt.record({ type: "notice", content: "Return your answer by calling `structured_output`.", source: "output" });
        continue;
      }
      // Cut off by the output cap or by the context window: the last tool call may be cut too.
      const cutOff = message.stop_reason === "max_tokens" || message.stop_reason === "model_context_window_exceeded";
      if (calls.length === 0) {
        if (cutOff) return finish("max_tokens");
        if (await moreToDo()) continue;
        if (rt.signal.aborted) return finish("interrupted");
        const stop = await rt.fire({ event: "Stop", stopHookActive: stopBlocks > 0, lastMessage: text }, { id: message.id });
        const cap = this.host.options.stopHookCap ?? HOOK_LIMITS.stopBlocks;
        if (stop.block && stopBlocks >= cap) {
          // Kept going `cap` times in a row: end anyway, and say so in the log.
          const why = `Stop hooks kept the run going ${cap} times in a row; it ends here.`;
          for (const r of stop.records) rt.record(r.block ? { ...r, block: undefined, failed: why } : r);
          return finish("end_turn");
        }
        for (const r of stop.records) rt.record(r);
        if (rt.signal.aborted) return finish("interrupted");
        if (!stop.block) return finish("end_turn");
        stopBlocks++;
        continue;
      }
      // Every call has its result; a hook that asked to stop ends the run here, before the next request.
      state.accepted = undefined;
      if (await this.host.toolRunner.run(run, cutOff, rt)) return finish(rt.signal.aborted ? "interrupted" : "blocked");
      if (asked.length && run === calls) {
        const res = [...this.host.log].reverse().find((e) => e.type === "tool_result" && e.id === asked[0]!.id);
        if (res && res.type === "tool_result" && !res.isError) {
          structured = state.accepted ?? { value: asked[0]!.input };
          return finish("end_turn");
        }
        invalidOutputs++;
      }
      if (output && invalidOutputs > (output.retries ?? 2)) return finish("output_invalid");
    }
  }
}
