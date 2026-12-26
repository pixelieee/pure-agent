// What a swarm's worker does at the moment, as its events tell: the tool call that runs, or the model's turn; and since when.
import type { Envelope } from "@pure-agent/core";

/** What a worker does now. */
export interface Doing {
  /** The tool that runs; unset while the model writes. */
  doing?: string;
  /** That call's input. */
  input?: unknown;
  /** When it began, in ms since 1970. */
  since: number;
}

export class Activity {
  /** The calls without a result yet. */
  private readonly calls = new Map<string, Doing>();
  private since = Date.now();

  see(e: Envelope["event"]): void {
    if (e.type === "tool_call") this.calls.set(e.id, { doing: e.name, input: e.input, since: Date.now() });
    else if (e.type === "tool_result" && this.calls.delete(e.id)) this.since = Date.now();
  }

  /** Of several calls at once, the one that began first: it is what takes long. */
  now(): Doing {
    const [first] = this.calls.values();
    return first ?? { since: this.since };
  }
}
