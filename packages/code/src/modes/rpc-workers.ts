// The requests of `pure --rpc` about a swarm's workers: which there are and what each did, also in a conversation that was
// opened again, and stepping in with one of them.
import { replay } from "../session/store.js";
import type { Swarm } from "../session/swarm.js";

import { WorkerFiles, type WorkerInfo } from "../session/swarm-files.js";
import { pastWorkers, swarmFolder } from "../session/swarm-mode.js";
import type { ModeContext } from "./context.js";
import { summarizeInput } from "./render.js";
import { required, type RpcRequest } from "./rpc-message.js";

function swarmOf({ session }: ModeContext): Swarm {
  if (!session.swarm) throw new Error("swarm mode is off");
  return session.swarm;
}

/** A worker as the client sees it: of a call's input, one line. */
const row = ({ input, ...w }: WorkerInfo) => ({ ...w, ...(input === undefined ? {} : { detail: summarizeInput(input) }) });

/** A worker as it is now. */
const workerLine = (swarm: Swarm, name: string) => ({ type: "worker", ...row(swarm.list().find((w) => w.name === name)!) });

/** The conversation's workers and their files; those of an earlier swarm are there while swarm mode is off too. */
function kept({ session }: ModeContext): { workers: WorkerInfo[]; filesOf(name: string): WorkerFiles | undefined } {
  const { swarm } = session;
  if (swarm) return { workers: swarm.list(), filesOf: (name) => swarm.filesOf(name) };
  const folder = swarmFolder(session);
  const files = folder && new WorkerFiles(folder.dir);
  const saved = files?.load(pastWorkers(session.agent.log, folder)) ?? [];
  // Without what only the swarm needs of them.
  return { workers: saved.map(({ roleFile: _file, reported: _reported, ...w }) => w), filesOf: () => files };
}

export const WORKER_REQUESTS: Record<string, RpcRequest> = {
  workers: { run: (ctx) => ({ type: "workers", workers: kept(ctx).workers.map(row) }) },

  // What the worker saved: while it works, a call that runs has no result.
  open_worker: {
    run(ctx, msg) {
      const name = required(msg, "name");
      const { workers, filesOf } = kept(ctx);
      const worker = workers.find((w) => w.name === name);
      const files = filesOf(name);
      if (!files || !worker) throw new Error(`this conversation has no worker ${name}`);
      const log = files.has(name) ? files.log(name, worker.state === "working").log : []; // it has only just started
      return { type: "worker_opened", name, events: replay(log, Infinity, true) };
    },
  },

  // The user steps in with one worker: a message to it while it works, or its end.
  steer_worker: {
    run(ctx, msg) {
      const [swarm, name] = [swarmOf(ctx), required(msg, "name")];
      swarm.tell(name, required(msg, "content"));
      return workerLine(swarm, name);
    },
  },

  stop_worker: {
    slow: true, // until its process has exited
    async run(ctx, msg) {
      const [swarm, name] = [swarmOf(ctx), required(msg, "name")];
      await swarm.stopWorker(name, true);
      return workerLine(swarm, name);
    },
  },
};
