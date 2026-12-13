// `pure --json "task"`: one task, every event as one JSON object per line, then exit with how it stopped.
import { emit, type ModeContext } from "./context.js";
import { exitCode } from "./print.js";
import { runTask, type TaskOutput } from "./task.js";

/** Events as NDJSON; an error as {"type":"error","message","retryable"} (and "code", the exit status, in --json). */
export const jsonOutput = (code?: (transient: boolean) => number): TaskOutput => ({
  event: emit,
  error: (message, transient) => emit({ type: "error", message, retryable: transient, ...(code ? { code: code(transient) } : {}) }),
});

export async function runJson(ctx: ModeContext, task: string): Promise<never> {
  const end = await runTask(
    ctx,
    task,
    jsonOutput((transient) => exitCode({ stop: "error", transient })),
  );
  ctx.lines.close();
  await ctx.session.end("exit");
  process.exit(exitCode(end, ctx.terminated));
}
