// /swarm <task>: the agent leads workers that run at the same time (session/swarm.ts). Bare /swarm lists them.
import { printOutput } from "../modes/print.js";
import { runTask } from "../modes/task.js";
import { swarmTable } from "../modes/swarm-table.js";
import type { SlashCommand } from "./types.js";

export const swarm: SlashCommand = {
  name: "swarm",
  args: "<task>",
  summary: "split a task among workers that run at the same time; without a task, list them",
  whileBusy: true,
  open: (ui, arg) => (arg.trim() ? (ui.swarm?.(arg.trim()) ?? false) : false),
  async run(ctx, arg) {
    const { session, out } = ctx;
    const task = arg.trim();
    if (!task) {
      const workers = session.swarm?.list() ?? [];
      if (workers.length) return out.print(...swarmTable(workers));
      return out.note(session.swarm ? "swarm mode is on · no workers yet" : "/swarm <task>: split a task among workers that run at the same time");
    }
    session.startSwarm();
    await runTask(ctx, task, printOutput(ctx));
    const done = session.swarm?.summary() ?? [];
    if (done.length) out.print(...swarmTable(done));
  },
};
