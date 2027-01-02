// One task on the session's agent, its events handed to the mode's output; saved as it goes and when it ends.
import type { Content, Envelope, Run, RunResult, StopReason } from "@pure-agent/core";
import type { ModeContext } from "./context.js";
import { describeError, isTransient } from "./errors.js";

/** Where a mode puts a task's events and its error. */
export interface TaskOutput {
  event(env: Envelope): void;
  /** The task failed: what to tell the user, and whether trying again later may work. */
  error(message: string, transient: boolean): void;
}

/** How a task ended and whether its conversation was saved, or an error (transient: trying again later may work). */
export type TaskEnd = { stop: StopReason; result: string; structured?: unknown; saved: boolean } | { stop: "error"; transient: boolean };

/** Stream one task to the mode and save the session before returning. `start` makes its run, for one that has to wait. */
export async function runTask(ctx: ModeContext, task: Content, out: TaskOutput, start = (): Run => ctx.session.stream(task)): Promise<TaskEnd> {
  let result: RunResult;
  let saved: boolean;
  ctx.agents.offer();
  try {
    const run = (ctx.current = start());
    for await (const env of run) out.event(env);
    result = await run.result;
  } catch (err) {
    const transient = isTransient(err);
    out.error(describeError(ctx, err), transient);
    return { stop: "error", transient };
  } finally {
    ctx.current = null;
    saved = ctx.session.save();
  }
  return { stop: result.stopReason, result: result.result, saved, ...(result.structured !== undefined ? { structured: result.structured } : {}) };
}
