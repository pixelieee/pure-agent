// A session's swarm mode: the swarm while it is on, the folder of one that is not saved, and what the model was told.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LogEvent, Tool } from "@pure-agent/core";
import type { Swarm } from "./swarm.js";
import { SWARM_NOTICE, SWARM_OFF, SWARM_OFF_BEGINS, SWARM_ON } from "./swarm-words.js";
import { type PastWorkers, startedWorkers } from "./swarm-earlier.js";
import { notCopied, WORKER_NAME, WorkerFiles } from "./swarm-files.js";

/** Makes a swarm, its workers' logs in `dir`, and the tools the lead gets for it. `past`: the workers it has already. */
export type MakeSwarm = (dir: string, past: PastWorkers) => { swarm: Swarm; tools: Tool[] };

/** Where a conversation keeps its swarm's workers. */
export interface SwarmFolder {
  dir: string;
  /** It is in the store: what is in it is this conversation's. A `--session` file, and what lies beside it, is the user's. */
  own: boolean;
}

/** The folder for the workers of a conversation; undefined when it is not saved. */
export function swarmFolder({ file, id, store }: { file?: string; id: string | null; store: { dir: string } }): SwarmFolder | undefined {
  if (file) return { dir: `${path.resolve(file)}.swarm`, own: false };
  return id ? { dir: path.join(store.dir, `${id}.swarm`), own: true } : undefined;
}

/** The workers that the conversation `log` has in its folder. */
export const pastWorkers = (log: readonly LogEvent[], folder?: SwarmFolder): PastWorkers => ({
  started: startedWorkers(log),
  others: folder?.own ?? false,
});

/** Swarm mode of one conversation after the other. */
export class SwarmMode {
  /** The swarm while the mode is on. */
  swarm?: Swarm;
  /** It was turned on, and the model has not been told yet. */
  private news = false;
  /** What the model was told last in this process, on or off. The notice may still wait to be logged. */
  private said?: boolean;
  /** The folder of a swarm whose conversation is not saved: made with its first worker. */
  private temp?: string;
  private readonly make: MakeSwarm;
  private readonly warn: (text: string) => void;

  /** `warn` tells the user about a folder that stays behind. */
  constructor(make: MakeSwarm, warn: (text: string) => void) {
    this.make = make;
    this.warn = warn;
  }

  /** Turn it on for the conversation `log`; `folder` keeps the workers' logs, else a temporary one does. */
  start(log: readonly LogEvent[], folder?: SwarmFolder): { swarm: Swarm; tools: Tool[] } {
    const dir = folder?.dir ?? (this.temp = path.join(os.tmpdir(), `pure-swarm-${randomBytes(8).toString("hex")}`));
    const made = this.make(dir, pastWorkers(log, folder));
    this.swarm = made.swarm;
    this.news = true;
    return made;
  }

  /**
   * The conversation `log` goes on in the folder `to`: its workers' files are copied there. Those in `from` stay for the
   * conversation that another pure goes on with.
   */
  move(log: readonly LogEvent[], from: SwarmFolder, to: SwarmFolder): void {
    const [old, files] = [new WorkerFiles(from.dir), new WorkerFiles(to.dir)];
    // Without a swarm, those in the log: the others in the folder may be the other pure's.
    for (const name of this.swarm?.list().map((w) => w.name) ?? startedWorkers(log))
      try {
        if (WORKER_NAME.test(name)) files.copy(this.swarm?.filesOf(name) ?? old, name);
      } catch (err) {
        this.warn(notCopied(name, err));
      }
    this.swarm?.moveTo(files);
  }

  /** What the model must be told before its next task, if anything: that it is on, or off after it believed it on. */
  notice(log: readonly LogEvent[]): string | undefined {
    const tell = this.swarm ? this.news : (this.said ?? had(log));
    this.news = false;
    if (!tell) return undefined;
    this.said = this.swarm !== undefined;
    if (!this.swarm) return SWARM_OFF;
    const earlier = this.swarm.earlier(log);
    return earlier ? `${SWARM_NOTICE}\n\n${earlier}` : SWARM_NOTICE;
  }

  /** Stop the workers and remove a temporary folder; one that can't be removed stays. Then off() or leave(). */
  async close(): Promise<void> {
    const { temp } = this;
    this.temp = undefined;
    const kept = await this.swarm?.close();
    if (kept) this.warn(kept);
    if (!temp) return;
    try {
      fs.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      // On Windows, when a program holds a file in it.
      this.warn(`the workers' conversations could not be removed (${(err as NodeJS.ErrnoException).code}): ${temp}`);
    }
  }

  /** The mode is off from here on. Returns whether it was on. */
  off(): boolean {
    const was = this.swarm !== undefined;
    this.swarm = undefined;
    this.news = false;
    return was;
  }

  /** The conversation ends: off, and the next one's model was told nothing. Returns whether it was on. */
  leave(): boolean {
    this.said = undefined;
    return this.off();
  }
}

/** Whether the model of a saved conversation still believes in a swarm: it had one, and nothing has said it is off. */
function had(log: readonly LogEvent[]): boolean {
  let on = false;
  for (const e of log)
    if (e.type === "notice" && e.source === "swarm") on = e.content.startsWith(SWARM_ON) || (on && !e.content.startsWith(SWARM_OFF_BEGINS));
  return on;
}
