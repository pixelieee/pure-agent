// /team <task>: the agent leads workers that run at the same time (session/team.ts). Bare /team lists them.
import { tokens } from "../config/providers.js";
import { printOutput } from "../modes/print.js";
import { runTask } from "../modes/task.js";
import type { WorkerInfo } from "../session/team.js";
import type { SlashCommand } from "./types.js";

const count = (n: number): string => (n < 1000 ? String(n) : tokens(n));

/** The workers as a table: what each did and the tokens it took, then the total. */
export function teamTable(workers: readonly WorkerInfo[]): string[] {
  const cells = (name: string, role: string, state: string, w: Pick<WorkerInfo, "turns" | "usage">) => [
    name,
    role,
    state,
    String(w.turns),
    count(w.usage.inputTokens + w.usage.cacheWriteTokens),
    count(w.usage.cacheReadTokens),
    count(w.usage.outputTokens),
  ];
  const total = { turns: 0, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } };
  for (const w of workers) {
    total.turns += w.turns;
    for (const k of Object.keys(total.usage) as (keyof typeof total.usage)[]) total.usage[k] += w.usage[k];
  }
  const rows = [
    ["worker", "role", "state", "turns", "new input", "cached", "output"],
    ...workers.map((w) => cells(w.name, w.role, w.state, w)),
    ...(workers.length > 1 ? [cells("total", "", "", total)] : []),
  ];
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  // Words to the left, numbers to the right.
  return rows.map((r) =>
    r
      .map((cell, i) => (i < 3 ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!)))
      .join("  ")
      .trimEnd(),
  );
}

export const team: SlashCommand = {
  name: "team",
  args: "<task>",
  summary: "split a task among workers that run at the same time; without a task, list them",
  whileBusy: true,
  open: (ui, arg) => (arg.trim() ? (ui.team?.(arg.trim()) ?? false) : false),
  async run(ctx, arg) {
    const { session, out } = ctx;
    const task = arg.trim();
    if (!task) {
      const workers = session.team?.list() ?? [];
      if (workers.length) return out.print(...teamTable(workers));
      return out.note(session.team ? "team mode is on · no workers yet" : "/team <task>: split a task among workers that run at the same time");
    }
    session.startTeam();
    await runTask(ctx, task, printOutput(ctx));
    const done = session.team?.summary() ?? [];
    if (done.length) out.print(...teamTable(done));
  },
};
