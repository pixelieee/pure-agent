// When a conversation is saved while a run goes on: after its prompt and at each step, so that little is lost if the
// process is killed.
import type { Agent, AgentEvent, Envelope, LogEvent, Tool } from "@pure-agent/core";
import { lastTurn, openCalls } from "./saved-log.js";

/** Saves one run's conversation as it goes on. */
export interface StepSaver {
  /** For the run's StreamOptions: saves the step, before any of these tools starts, when one may change something. */
  beforeTools(this: void, tools: readonly Tool[]): void;
  /** To be given each event of the run. */
  onEvent(env: Envelope): void;
}

/** A sub-agent's tool counts as reading: what the sub-agent does is asked for by itself. */
const changes = (tool: Tool) => tool.permission !== "read" || tool.spawns === true;

/**
 * A saver for one run of `agent`; it calls `write` when the log is to be saved: after the prompt and once every call of a
 * step has its result. A step with a call that may change something is also saved before its calls run, and at each result:
 * whoever goes on with the conversation must know what was done, and what may have been (see readLog).
 * What `write` throws is dropped: the next step saves again.
 */
export function stepSaver(agent: Agent, write: (log: LogEvent[]) => void): StepSaver {
  // An answer without calls ends the task, which saves it.
  const calling = (e: AgentEvent) => e.type === "model_response" && e.message.content.some((b) => b.type === "tool_use");
  const due = (e: AgentEvent) => e.type === "user" || e.type === "tool_result" || calling(e);
  let saved = 0;
  /** Where the last step that may have changed something is in the log. */
  let changing = -1;
  const save = (startsChange = false) => {
    const { log } = agent;
    const step = lastTurn(log);
    if (startsChange) changing = step;
    // The log may be ahead of the events: calls answered together are all in it by the first one's event, and saved once.
    const n = log.filter(due).length;
    if (n === saved) return;
    // A step that only reads can be done again, and waits for its end; so does one of which nothing runs yet.
    if (step !== changing && openCalls(log).length) return;
    try {
      write(log);
      saved = n;
    } catch {
      // A full disk, or on Windows a reader of the file (an editor, a scanner): the next one does it, or the save at the end.
    }
  };
  return {
    beforeTools: (tools) => {
      if (tools.some(changes)) save(true);
    },
    onEvent: (env) => {
      if (env.agent === agent.name && due(env.event)) save();
    },
  };
}
