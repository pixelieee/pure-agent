// Messages sent into a running task (steers) wait until the task's next step. Who keeps them till then goes by this.
import type { Envelope } from "@pure-agent/core";

/** Whether the task has dealt with the oldest message that waits for it: it took the message in, or a hook refused it. */
export function settlesSteer({ agent, event: e }: Envelope): boolean {
  if (agent !== "agent") return false; // a sub-agent's or a worker's own
  return (e.type === "user" && e.steer === true) || (e.type === "hook" && e.event === "UserPromptSubmit" && e.steer === true && !!e.block);
}
