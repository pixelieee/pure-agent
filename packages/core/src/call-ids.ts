// The ids of tool calls. In a conversation each call has an id that no other had: one that a model API repeats, or that
// has unusual characters, is replaced before the response goes into the log. Some model APIs, and the providers that
// number calls themselves, count per conversation, so sub-agents would share ids. Outside its own log, a sub-agent's
// calls have ids of their own: `#3#call_1_0` is the call `call_1_0` of the third sub-agent run of this process.
// The `#` never stands in the id of a call in the log, and may stand in a file's name everywhere.
import type { ContentBlock } from "@pure-agent/ai";
import type { HookRecord } from "./hooks.js";
import type { AgentEvent, LogEvent } from "./types.js";

let subRuns = 0;

/** The hook events that belong to a tool call: the `id` of their records is the call's. */
const ON_CALLS: readonly HookRecord["event"][] = ["PreToolUse", "PostToolUse", "PostToolUseFailure"];

/** The next model turn of a log: after its turns and `offset` more, and after those its calls are numbered with (`call_<turn>_<n>`). */
export function nextCallTurn(log: readonly LogEvent[], offset: number): number {
  let last = BigInt(offset + log.filter((e) => e.type === "model_response").length);
  const track = (id: string) => {
    const match = /^call_(\d+)_\d+$/.exec(id);
    if (match && BigInt(match[1]!) > last) last = BigInt(match[1]!);
  };
  for (const e of log)
    if (e.type === "tool_result") track(e.id);
    else if (e.type === "model_response") for (const b of e.message.content) if (b.type === "tool_use") track(b.id);
  if (last >= BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError("Tool call turn counter exceeded MAX_SAFE_INTEGER");
  return Number(last) + 1;
}

/** What the id of a call looks like in the log: every model API takes it back, and it has no `#`. */
const PLAIN = /^[A-Za-z0-9_-]+$/;

/** The ids that the calls of a conversation have had, also before a reset or a compaction. A nested run has a set of its own. */
export class UsedCallIds {
  private readonly used: Set<string>;

  /** Those of a log, whatever they look like, and of the conversation `before` it. */
  constructor(log: readonly LogEvent[], before?: UsedCallIds) {
    this.used = new Set(before?.used);
    for (const e of log)
      if (e.type === "tool_result") this.used.add(e.id);
      else if (e.type === "model_response") this.add(e.message.content);
  }

  /** Count the ids of a response as used, whatever they look like. */
  add(content: readonly ContentBlock[]): void {
    for (const b of content) if (b.type === "tool_use") this.used.add(b.id);
  }

  /** The content of a new response, with a new id for each call whose own is used or not plain. `turn` numbers them. */
  name(content: ContentBlock[], turn: number): ContentBlock[] {
    const given = new Set(content.flatMap((b) => (b.type === "tool_use" ? [b.id] : [])));
    let n = 0;
    return content.map((b) => {
      if (b.type !== "tool_use") return b;
      let { id } = b;
      if (typeof id !== "string" || !PLAIN.test(id) || this.used.has(id))
        do id = `call_${turn}_${n++}`;
        while (this.used.has(id) || given.has(id));
      this.used.add(id);
      return id === b.id ? b : { ...b, id };
    });
  }
}

/** Names the calls of one run. A top-level run's keep the ids that they have in the log. */
export class CallIds {
  private readonly prefix: string;

  constructor(nested: boolean) {
    this.prefix = nested ? `#${++subRuns}#` : "";
  }

  /** The id for events, inputs, gates and hooks. */
  of(id: string): string {
    return this.prefix + id;
  }

  /** An event of the run as its stream has it. The one in the log is not changed. */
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
