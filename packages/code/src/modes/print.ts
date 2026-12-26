// `pure "task"`: one task, human-readable, then exit with how it stopped.
import { swarmTable } from "./swarm-table.js";
import type { ModeContext } from "./context.js";
import { c, safe } from "../common/terminal-text.js";
import { runTask, type TaskEnd, type TaskOutput } from "./task.js";

/** A task's events as readable lines (also the plain interactive prompt's output); an error goes to stderr. */
export const printOutput = (ctx: ModeContext): TaskOutput => ({
  event: (env) => ctx.renderer.render(env),
  error: (message) => {
    ctx.renderer.newline();
    process.stderr.write(`${c.red(`error: ${safe(message)}`)}\n`);
  },
});

/**
 * Exit status of a one-shot task:
 * 0 finished; 1 failed; 3 stopped at a limit (--max-turns, --timeout), with what it got done (`pure -c` goes on);
 * 75 a failure that may go away (rate limit, overload, 5xx, connection) after the agent's own retries;
 * 130 interrupted (Ctrl+C); 143 stopped by SIGTERM.
 */
export function exitCode(end: TaskEnd, terminated = false): number {
  if (end.stop === "end_turn") return 0;
  if (end.stop === "interrupted") return terminated ? 143 : 130;
  if (end.stop === "max_turns" || end.stop === "timeout") return 3;
  if (end.stop === "error") return end.transient ? 75 : 1;
  return 1;
}

/**
 * Output goes to one terminal as it streams, as in a chat. When stdout is a pipe or a file (or stderr is), the
 * progress goes to stderr and stdout gets only the final answer, so `pure "task" > out.txt` holds just that.
 */
export async function runPrint(ctx: ModeContext, task: string): Promise<never> {
  const split = !(process.stdout.isTTY && process.stderr.isTTY);
  if (split) ctx.renderer.to(process.stderr);
  const end = await runTask(ctx, task, printOutput(ctx));
  // With --json-schema the answer is the JSON, one line; otherwise the final text.
  if (end.stop !== "error" && end.structured !== undefined) {
    if (!split) ctx.renderer.newline();
    process.stdout.write(`${JSON.stringify(end.structured)}\n`);
  } else if (split && end.stop !== "error" && end.result && !ctx.opt["json-schema"])
    process.stdout.write(end.result.endsWith("\n") ? end.result : `${end.result}\n`);
  const workers = ctx.session.swarm?.summary() ?? [];
  if (workers.length)
    process.stderr.write(
      `${swarmTable(workers)
        .map((r) => c.gray(r))
        .join("\n")}\n`,
    );
  ctx.lines.close();
  await ctx.session.end("exit");
  process.exit(exitCode(end, ctx.terminated));
}
