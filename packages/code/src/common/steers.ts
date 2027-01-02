// Messages sent into a running task (steers) wait until the task's next step. Who keeps them till then goes by this.
import type { Envelope } from "@pure-agent/core";

/** Whether an event says that a hook refused a message: the task's own, or with `steer` one sent into the running task. */
export function refusesPrompt(e: Envelope["event"]): e is Extract<Envelope["event"], { type: "hook" }> & { block: string } {
  return e.type === "hook" && e.event === "UserPromptSubmit" && !!e.block;
}

/** Whether the task has dealt with the oldest message that waits for it: it took the message in, or a hook refused it. */
export function settlesSteer({ agent, event: e }: Envelope): boolean {
  if (agent !== "agent") return false; // a sub-agent's or a worker's own
  return (e.type === "user" || refusesPrompt(e)) && e.steer === true;
}
