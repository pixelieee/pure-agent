// `pure "task"`: one task, human-readable, then exit with how it stopped.
import type { ModeContext } from "./context.js";
import { c, safe } from "./render.js";
import { runTask, type TaskOutput } from "./task.js";

/** A task's events as readable lines (also the plain interactive prompt's output). */
export const printOutput = (ctx: ModeContext): TaskOutput => ({
  event: (env) => ctx.renderer.render(env),
  error: (message) => {
    ctx.renderer.newline();
    console.log(c.red(`error: ${safe(message)}`));
  },
});

/** Exit status of one task: 0 finished, 130 interrupted, 1 anything else. */
export const exitCode = (stop: string): number => (stop === "end_turn" ? 0 : stop === "interrupted" ? 130 : 1);

export async function runPrint(ctx: ModeContext, task: string): Promise<never> {
  const stop = await runTask(ctx, task, printOutput(ctx));
  ctx.lines.close();
  await ctx.session.end("exit");
  process.exit(exitCode(stop));
}
