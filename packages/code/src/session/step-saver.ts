// When a conversation is saved while a run goes on: after its prompt and at each step, so that little is lost if the
// process is killed.
import type { Agent, AgentEvent, Envelope, LogEvent, Tool } from "@pure-agent/core";
import { lastTurn, openCalls } from "./saved-log.js";

/** Saves one run's conversation as it goes on. */
export interface StepSaver {
  /**
   * For the run's StreamOptions: saves the step, before any of these tools starts, when one may change something. An
   * interrupt that came in while the save was written then still keeps them from starting.
   */
  beforeTools(this: void, tools: readonly Tool[]): Promise<void>;
  /** To be given each event of the run. */
  onEvent(env: Envelope): void;
}

/** What a StepSaver works with. */
export interface StepSaverHost {
  /** Save the log. When it throws, the next step saves again. */
  write(log: LogEvent[]): void;
  /** Two saves in a row have failed, for the first time in the run. The same save tried twice counts as one. */
  failed(err: unknown): void;
  /** Resolves once the input that came in during a `write` has been handled: it blocks. */
  inputRead(): Promise<void>;
}

/** Whether a call may change something, asked about or not. A sub-agent's tool has the permission of reading: what the sub-agent does is asked for by itself. */
const changes = (tool: Tool) => tool.permission !== "read" || tool.mayChange === true || tool.spawns === true;

/**
 * A saver for one run of `agent`: it saves after the prompt and once every call of a step has its result. A step with a
 * call that may change something is also saved before that call runs, and at each result: whoever goes on with the
 * conversation must know what was done, and what may have been (see readLog).
 */
export function stepSaver(agent: Agent, host: StepSaverHost): StepSaver {
  // An answer without calls ends the task, which saves it.
  const calling = (e: AgentEvent) => e.type === "model_response" && e.message.content.some((b) => b.type === "tool_use");
  const due = (e: AgentEvent) => e.type === "user" || e.type === "tool_result" || calling(e);
  let saved = 0;
  /** Where the last step that may have changed something is in the log. */
  let changing = -1;
  /** What the last save, if it failed, was to save (its `n`); -1 when it did not. */
  let failing = -1;
  let told = false;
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
      host.write(log);
      saved = n;
      failing = -1;
    } catch (err) {
      // On Windows a reader of the file (an editor, a scanner) is enough, and the next save does it: only then is it told.
      // Before a call and at the result before it, the same is saved within a moment: that is one save.
      if (!told && failing !== -1 && failing !== n) {
        told = true;
        host.failed(err);
      }
      failing = n;
    }
  };
  return {
    beforeTools: async (tools) => {
      if (!tools.some(changes)) return;
      save(true);
      // Also without a save here: the one of the result before may have taken as long.
      await host.inputRead();
    },
    onEvent: (env) => {
      if (env.agent === agent.name && due(env.event)) save();
    },
  };
}
