// `pure --json "task"`: one task, every event as one JSON object per line, then exit with how it stopped.
import { emit, type ModeContext } from "./context.js";
import { exitCode } from "./print.js";
import { runTask, type TaskOutput } from "./task.js";

/** Events as NDJSON; an error as {"type":"error","message"}. */
export const jsonOutput = (): TaskOutput => ({ event: emit, error: (message) => emit({ type: "error", message }) });

export async function runJson(ctx: ModeContext, task: string): Promise<never> {
  const stop = await runTask(ctx, task, jsonOutput());
  ctx.lines.close();
  await ctx.session.end("exit");
  process.exit(exitCode(stop));
}
