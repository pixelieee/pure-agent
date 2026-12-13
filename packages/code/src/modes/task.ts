// One task on the session's agent, its events handed to the mode's output; saved when it ends.
import type { Envelope, StopReason } from "@pure-agent/core";
import type { ModeContext } from "./context.js";
import { describeError } from "./errors.js";

/** Where a mode puts a task's events and its error. */
export interface TaskOutput {
  event(env: Envelope): void;
  error(message: string): void;
}

/** Run one task. Returns how it stopped, or "error". */
export async function runTask(ctx: ModeContext, task: string, out: TaskOutput): Promise<StopReason | "error"> {
  try {
    const run = (ctx.current = ctx.session.stream(task));
    for await (const env of run) out.event(env);
    return (await run.result).stopReason;
  } catch (err) {
    out.error(describeError(ctx, err));
    return "error";
  } finally {
    ctx.current = null;
    ctx.session.save();
  }
}
