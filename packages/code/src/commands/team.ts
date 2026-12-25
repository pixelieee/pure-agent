// /team <task>: the agent leads workers that run at the same time (session/team.ts). Bare /team lists them.
import { printOutput } from "../modes/print.js";
import { runTask } from "../modes/task.js";
import { teamTable } from "../modes/team-table.js";
import type { SlashCommand } from "./types.js";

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
