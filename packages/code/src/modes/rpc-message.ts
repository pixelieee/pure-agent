// The lines a client sends to `pure --rpc`, and what a request to it is. A client writes them, so every field is checked
// where it is read.
import type { ModeContext } from "./context.js";
import type { LateMessages } from "./late-messages.js";

/** A line from the client: a JSON object, its fields not checked yet. */
export type RpcMessage = Record<string, unknown>;

/** What a line's `type` asks for, with one reply. */
export interface RpcRequest {
  /** The reply waits for the network: the lines after it are read meanwhile. */
  slow?: boolean;
  /**
   * The reply; undefined for none. Throws an error with a message for the client. `late` takes messages to the
   * task; `gone` is aborted when nobody waits for the reply any more.
   */
  run(ctx: ModeContext, msg: RpcMessage, late: LateMessages, gone: AbortSignal): object | undefined | Promise<object | undefined>;
}

/** A string field that must be there. Throws when it is not, or is blank. */
export function required(msg: RpcMessage, field: string): string {
  const v = msg[field];
  if (typeof v !== "string" || !v.trim()) throw new Error(`${String(msg.type)} needs a non-empty string "${field}"`);
  return v;
}

/** The same for a field that may be left out. */
export const optional = (msg: RpcMessage, field: string): string | undefined => (msg[field] === undefined ? undefined : required(msg, field));
