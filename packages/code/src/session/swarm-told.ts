// Which reports on workers' tasks the lead's saved log has. A later session goes by that log, so a report counts as had only
// once it was saved with it: pure can be killed before that.
import type { LogEvent } from "@pure-agent/core";

/** What is kept of a worker for this. */
interface ReportedWorker {
  /** The number of its last task. */
  tasks: number;
  /** The last of its tasks whose report is in the lead's saved log. */
  reported?: number;
  /** Another one for each task: a task that was never saved is not counted, and the next one has its number. */
  prefix: string;
}

/** A worker's task that the lead gets a report on. */
export interface ReportedTask<W> {
  worker: W;
  task: number;
  prefix: string;
}

/** The last task of `worker` as it is now. */
export const lastTask = <W extends ReportedWorker>(worker: W): ReportedTask<W> => ({ worker, task: worker.tasks, prefix: worker.prefix });

export class Told<W extends ReportedWorker> {
  private open: { text: string; of: ReportedTask<W>[] }[] = [];

  /** The lead took `text`, the reports on these tasks. */
  took(text: string, of: ReportedTask<W>[]): void {
    this.open.push({ text, of });
  }

  /** The lead's log was saved as `log`: notes what it has now, and returns the workers that this changed. */
  saved(log: readonly LogEvent[]): W[] {
    if (!this.open.length) return [];
    const notices = log.flatMap((e) => (e.type === "notice" && e.source === "swarm" ? [e.content] : []));
    const has = ({ text }: { text: string }) => notices.some((n) => n.includes(text));
    const now = this.open.filter(has).flatMap((t) => t.of);
    this.open = this.open.filter((t) => !has(t));
    return now.flatMap(({ worker: w, task, prefix }) => {
      if (task > w.tasks || (task === w.tasks && prefix !== w.prefix) || task <= (w.reported ?? 0)) return [];
      w.reported = task;
      return [w];
    });
  }
}
