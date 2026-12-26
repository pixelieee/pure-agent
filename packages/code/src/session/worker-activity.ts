// What a swarm's worker does at the moment, as its events tell: the tool call that runs, or the model's turn; and since when.
// Also what the lead is told when no event came for long.
import type { Envelope } from "@pure-agent/core";
import { quoted, quotedString } from "../common/quoted.js";

/** Characters of a command in the notice. */
const MAX_COMMAND = 500;

/** The notice on worker `name`, whose last sign came at `sign` (ms since 1970) and which does `now`. */
export function silentFor(name: string, sign: number, { doing, input }: Doing): string {
  const minutes = Math.max(1, Math.round((Date.now() - sign) / 60_000));
  const command = (input as { command?: unknown } | null | undefined)?.command;
  const what = doing
    ? `Its ${quoted(doing)} call still runs${typeof command === "string" ? `: ${quotedString(command, MAX_COMMAND)}` : ""}.`
    : "Its model has not answered.";
  return `Nothing has come from worker ${name} for ${minutes} minute${minutes === 1 ? "" : "s"}. ${what} If that can be right, end your turn and wait on; if not, stop it.`;
}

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
