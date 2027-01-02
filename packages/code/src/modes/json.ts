// `pure --json "task"`: one task, every event as one JSON object per line, then exit with how it stopped.
import type { Envelope } from "@pure-agent/core";
import { emit, type ModeContext } from "./context.js";
import { exitCode } from "./print.js";
import { runTask, type TaskOutput } from "./task.js";

/** Events as NDJSON; an error as {"type":"error","message","retryable"} (and "code", the exit status, in --json). */
export const jsonOutput = (code?: (transient: boolean) => number): TaskOutput => ({
  event: emit,
  error: (message, transient) => emit({ type: "error", message, retryable: transient, ...(code ? { code: code(transient) } : {}) }),
});

/** Tell the client of a save that failed in a task on stdout, beside the task's events. */
export function reportNotSaved(ctx: ModeContext): void {
  ctx.session.notSaved = (message) => emit({ type: "not_saved", message });
}

/** Stream NDJSON, holding only the root done until saving settles which session can be resumed. */
export async function runJson(ctx: ModeContext, task: string): Promise<never> {
  const out = jsonOutput((transient) => exitCode({ stop: "error", transient }));
  const root = ctx.session.agent.name;
  reportNotSaved(ctx);
  let done: Envelope | undefined;
  const end = await runTask(ctx, task, {
    ...out,
    event: (env) => {
      if (env.event.type === "done" && env.agent === root && ctx.session.id !== null) done = env;
      else emit(env);
    },
  });
  let savedId = end.stop !== "error" && end.saved ? ctx.session.id : null;
  ctx.lines.close();
  if (await ctx.session.end("exit")) savedId = ctx.session.id;
  if (done && end.stop !== "error") emit(savedId ? { ...done, event: { ...done.event, sessionId: savedId } } : done);
  process.exit(exitCode(end, ctx.terminated));
}
