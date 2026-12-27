// When a conversation is saved while a run goes on: after its prompt and at each step, so that little is lost if the
// process is killed.
import type { ToolUseBlock } from "@pure-agent/ai";
import type { Agent, AgentEvent, AgentOptions, Envelope, LogEvent } from "@pure-agent/core";
import { lastCalls } from "./saved-log.js";

/**
 * Give each event of a run of `agent`, which was made with `options`, to the function that this returns; it calls `write` when the log is to be saved.
 * A step with a call that may change something is also saved when its calls begin, which is once all of them are approved,
 * and at each result: whoever goes on with the conversation must know what was done, and what may have been (see readLog).
 * What `write` throws is dropped: the next step saves again.
 */
export function stepSaver(
  agent: Agent,
  options: Pick<AgentOptions, "canUseTool" | "deferred">,
  write: (log: LogEvent[]) => void,
): (env: Envelope) => void {
  // An answer without calls ends the task, which saves it.
  const calling = (e: AgentEvent) => e.type === "model_response" && e.message.content.some((b) => b.type === "tool_use");
  const due = (e: AgentEvent) => e.type === "user" || e.type === "tool_result" || e.type === "approval" || calling(e);
  /** The tool of a call; tool_call stands for the deferred tool it names. */
  const toolOf = ({ name, input }: ToolUseBlock) =>
    name === "tool_call" ? options.deferred?.get(String((input as { name?: unknown } | null)?.name)) : agent.tools.find((t) => t.name === name);
  /** Whether the call goes through the approval gate, which leaves a record. */
  const gated = (call: ToolUseBlock) => options.canUseTool !== undefined && (toolOf(call)?.permission ?? "read") !== "read";
  /** A sub-agent's tool counts as reading: what the sub-agent does is asked for by itself. */
  const changes = (call: ToolUseBlock) => {
    const tool = toolOf(call);
    return tool !== undefined && (tool.permission !== "read" || tool.spawns === true);
  };
  let saved = 0;
  return (env) => {
    if (env.agent !== agent.name || !due(env.event)) return;
    const { log } = agent;
    // The log may be ahead of the events: calls answered together are all in it by the first one's event, and saved once.
    const n = log.filter(due).length;
    if (n === saved) return;
    const { calls, open, undecided } = lastCalls(log);
    // A step that only reads can be done again, and waits for its end. While one waits for an approval, none has begun.
    if (open.length && (!calls.some(changes) || undecided.some(gated))) return;
    try {
      write(log);
      saved = n;
    } catch {
      // A full disk, or on Windows a reader of the file (an editor, a scanner): the next one does it, or the save at the end.
    }
  };
}
