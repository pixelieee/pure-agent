// One task on the session's agent, its events handed to the mode's output; saved when it ends.
import type { Envelope, StopReason } from "@pure-agent/core";
import type { ModeContext } from "./context.js";
import { describeError, isTransient } from "./errors.js";

/** Where a mode puts a task's events and its error. */
export interface TaskOutput {
  event(env: Envelope): void;
  /** The task failed: what to tell the user, and whether trying again later may work. */
  error(message: string, transient: boolean): void;
}

/** How a task ended: its stop reason and final text, or an error (transient: it may work if tried again later). */
export type TaskEnd = { stop: StopReason; result: string; structured?: unknown } | { stop: "error"; transient: boolean };

/** Run one task. */
export async function runTask(ctx: ModeContext, task: string, out: TaskOutput): Promise<TaskEnd> {
  try {
    const run = (ctx.current = ctx.session.stream(task));
    for await (const env of run) out.event(env);
    const r = await run.result;
    return { stop: r.stopReason, result: r.result, ...(r.structured !== undefined ? { structured: r.structured } : {}) };
  } catch (err) {
    const transient = isTransient(err);
    out.error(describeError(ctx, err), transient);
    return { stop: "error", transient };
  } finally {
    ctx.current = null;
    ctx.session.save();
  }
}
