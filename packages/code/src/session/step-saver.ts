// When a conversation is saved while a run goes on: after its prompt and at each step, so that little is lost if the
// process is killed.
import type { Agent, AgentEvent, Envelope, LogEvent } from "@pure-agent/core";
import { lastCalls } from "./saved-log.js";

/**
 * Give each event of a run of `agent` to the function that this returns; it calls `write` when the log is to be saved.
 * A step with a call that may change something is also saved before its results are in: whoever goes on with the
 * conversation must know that the call was made (see readLog). What `write` throws is dropped: the next step saves again.
 */
export function stepSaver(agent: Agent, write: (log: LogEvent[]) => void): (env: Envelope) => void {
  // An answer without calls ends the task, which saves it.
  const calling = (e: AgentEvent) => e.type === "model_response" && e.message.content.some((b) => b.type === "tool_use");
  const due = (e: AgentEvent) => e.type === "user" || e.type === "tool_result" || calling(e);
  const changes = (name: string) => (agent.tools.find((t) => t.name === name)?.permission ?? "read") !== "read";
  let saved = 0;
  let savedStep = 0;
  return (env) => {
    if (env.agent !== agent.name || !due(env.event)) return;
    const { log } = agent;
    // The log may be ahead of the events: calls answered together are all in it by the first one's event, and saved once.
    const n = log.filter(due).length;
    if (n === saved) return;
    const { calls, open } = lastCalls(log);
    const step = log.filter(calling).length;
    // Between its beginning and its end a step is not saved again; one that only reads can be done again, and waits for its end.
    if (open.length && (step === savedStep || !calls.some((c) => changes(c.name)))) return;
    try {
      write(log);
      [saved, savedStep] = [n, step];
    } catch {
      // A full disk, or on Windows a reader of the file (an editor, a scanner): the next one does it, or the save at the end.
    }
  };
}
