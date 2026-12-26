// What the lead is told of the workers that a conversation had before, when it goes on with a swarm: how far each came,
// as its own saved conversation says, and the last message of those whose report never reached the lead.
import type { LogEvent } from "@pure-agent/core";
import { ChangedFiles, lastMessage, workerReport } from "./swarm-report.js";
import { replay } from "./store.js";

/** The last task in a worker's log: how it ended, if the log says so, its last words and what the user told it. */
function lastTask(log: readonly LogEvent[]) {
  const changed = new ChangedFiles();
  const told: string[] = [];
  let text = "";
  let done: Extract<LogEvent, { type: "done" }> | undefined;
  for (const event of replay(log, 1, true)) {
    const e = event as LogEvent; // replay() adds text and tool_call events, which only `changed` reads
    changed.see(e);
    if (e.type === "user" && e.by === "user" && typeof e.content === "string") told.push(e.content);
    if (e.type === "model_response") text = e.message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("") || text;
    if (e.type === "done") done = e;
  }
  return { changed, told, text: done?.result || text, done };
}

/** Whether a worker's last task came to its own end, also when nobody was there to note it. */
export const finished = (log: readonly LogEvent[]): boolean => lastTask(log).done?.stopReason === "end_turn";

/** A worker from before: `state` is what the swarm kept of it. */
export interface EarlierWorker {
  name: string;
  state: "done" | "stopped" | "failed";
  log: readonly LogEvent[];
}

/** One worker, for the lead with the log `lead`. */
function line({ name, state, log }: EarlierWorker, lead: readonly LogEvent[]): string {
  const { changed, told, text, done } = lastTask(log);
  const how = state === "failed" ? "failed" : state === "stopped" ? "was stopped before it finished" : "has finished";
  const last = text && lastMessage(name, text);
  if (last && lead.some((e) => e.type === "notice" && e.source === "swarm" && e.content.includes(last)))
    return `Worker ${name} ${how}; you had its report.`;
  const stop = state === "done" ? "end_turn" : (done?.stopReason ?? "error");
  return workerReport(name, `Worker ${name} ${how}.`, { stop, text, unread: [] }, changed, told, false);
}

/** The notice's part about the workers from before; undefined when there are none. */
export function earlierWorkers(workers: readonly EarlierWorker[], lead: readonly LogEvent[]): string | undefined {
  if (!workers.length) return undefined;
  return [
    "This conversation has workers from before. None of them is running now; send goes on with one, from its own conversation:",
    ...workers.map((w) => line(w, lead)),
  ].join("\n\n");
}
