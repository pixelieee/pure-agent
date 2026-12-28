// /swarm <task>: the agent leads workers that run at the same time (session/swarm.ts). Bare /swarm lists them; `stop` and
// `tell` with a worker's name step in with that one.
import { printOutput } from "../modes/print.js";
import { runTask } from "../modes/task.js";
import { swarmTable } from "../modes/swarm-table.js";
import type { SlashCommand } from "./types.js";

const STEPS = "/swarm stop <worker> · /swarm tell <worker> <message>";

/** What `/swarm <arg>` asks of one worker; "usage" when a part is missing. */
export type WorkerStep = { do: "stop"; name: string } | { do: "tell"; name: string; message: string } | { do: "usage" };

/**
 * Whether `arg` steps in with one of `workers` rather than being a task: "stop" and at most one word, or "tell" alone or
 * with the name of a worker. "tell me what they found" is a task, and so is everything while there are no workers.
 */
export function workerStep(arg: string, workers: readonly { name: string }[]): WorkerStep | undefined {
  if (!workers.length) return undefined;
  if (arg === "stop" || arg === "tell") return { do: "usage" };
  const stop = /^stop\s+(\S+)$/.exec(arg);
  if (stop) return { do: "stop", name: stop[1]! };
  const tell = /^tell\s+(\S+)(?:\s+(\S[\s\S]*))?$/.exec(arg);
  if (!tell || !workers.some((w) => w.name === tell[1])) return undefined;
  return tell[2] ? { do: "tell", name: tell[1]!, message: tell[2] } : { do: "usage" };
}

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
      if (workers.length) return out.print(...swarmTable(workers), STEPS);
      return out.note(session.swarm ? "swarm mode is on · no workers yet" : "/swarm <task>: split a task among workers that run at the same time");
    }
    const step = workerStep(task, session.swarm?.list() ?? []);
    if (step?.do === "usage") return out.note(STEPS);
    if (step) {
      try {
        if (step.do === "tell") {
          const waits = session.swarm!.list().some((w) => w.name === step.name && w.state === "queued");
          session.swarm!.tell(step.name, step.message);
          return out.note(waits ? `${step.name} gets it when it starts` : `${step.name} reads it at its next step`);
        }
        const idle = session.swarm!.list().some((w) => w.name === step.name && w.state !== "working" && w.state !== "queued");
        await session.swarm!.stopWorker(step.name, true);
        return out.note(idle ? `${step.name} was not working` : `${step.name} is stopped`);
      } catch (err) {
        return out.note((err as Error).message, "warning");
      }
    }
    session.startSwarm();
    await runTask(ctx, task, printOutput(ctx));
    const done = session.swarm?.summary() ?? [];
    if (done.length) out.print(...swarmTable(done));
  },
};
