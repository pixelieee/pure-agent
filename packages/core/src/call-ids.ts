// The ids of a run's tool calls, as the rest of the program sees them. Some model APIs, and the providers that number
// calls themselves, count per conversation, so sub-agents would share ids. Outside its own log, a sub-agent's calls
// have ids of their own: `#3:call_1_0` is the call `call_1_0` of the third sub-agent run of this process.
import type { HookRecord } from "./hooks.js";
import type { AgentEvent, LogEvent } from "./types.js";

let subRuns = 0;

/** The hook events that belong to a tool call: the `id` of their records is the call's. */
const ON_CALLS: readonly HookRecord["event"][] = ["PreToolUse", "PostToolUse", "PostToolUseFailure"];

/** The latest model turn that a call in the log was numbered with (`call_<turn>_<n>`), or 0. */
export function lastCallTurn(log: readonly LogEvent[]): bigint {
  let last = 0n;
  const track = (id: string) => {
    const match = /^call_(\d+)_\d+$/.exec(id);
    if (match && BigInt(match[1]!) > last) last = BigInt(match[1]!);
  };
  for (const e of log)
    if (e.type === "tool_result") track(e.id);
    else if (e.type === "model_response") for (const b of e.message.content) if (b.type === "tool_use") track(b.id);
  return last;
}

/** Names the calls of one run. A top-level run's keep the ids that the model's API gave them. */
export class CallIds {
  private readonly prefix: string;

  constructor(nested: boolean) {
    this.prefix = nested ? `#${++subRuns}:` : "";
  }

  /** The id for events, inputs, gates and hooks. */
  of(id: string): string {
    return this.prefix + id;
  }

  /** An event of the run as its stream has it. The one in the log is not changed: the model's API gets its own ids back. */
  event(e: AgentEvent): AgentEvent {
    if (!this.prefix) return e;
    switch (e.type) {
      case "tool_call":
      case "tool_output":
      case "tool_result":
      case "approval_request":
      case "approval":
      case "question_request":
        return { ...e, id: this.of(e.id) };
      case "hook":
        return ON_CALLS.includes(e.event) ? { ...e, id: this.of(e.id) } : e;
      case "model_response": {
        const content = e.message.content.map((b) => (b.type === "tool_use" ? { ...b, id: this.of(b.id) } : b));
        return { ...e, message: { ...e.message, content } };
      }
      case "done":
        return e.denied ? { ...e, denied: e.denied.map((d) => ({ ...d, id: this.of(d.id) })) } : e;
      default:
        return e;
    }
  }
}
