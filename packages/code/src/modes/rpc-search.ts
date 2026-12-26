// Searching the saved conversations over --rpc.
import path from "node:path";
import { searchSessions } from "../session/search.js";
import { SessionStore } from "../session/store.js";
import type { ModeContext } from "./context.js";
import { required, type RpcMessage, type RpcRequest } from "./rpc-message.js";

/** The most directories of one search: each has a folder to list. */
const MAX_CWDS = 1000;

/** The stores of the directories in `cwds`; this directory's when there are none given. */
function storesOf({ session }: ModeContext, { cwds }: RpcMessage): SessionStore[] {
  if (cwds === undefined) return [session.store];
  if (!Array.isArray(cwds) || !cwds.every((c) => typeof c === "string" && path.isAbsolute(c)))
    throw new Error('search needs a list of absolute paths as "cwds"');
  if (cwds.length > MAX_CWDS) throw new Error(`"cwds" has at most ${MAX_CWDS} directories`);
  return cwds.map((cwd: string) => new SessionStore(session.store.home, path.resolve(cwd)));
}

/** The `search` request. A new one ends the one before, as somebody types: that one is answered with an error. */
export function searchRequest(): RpcRequest {
  let last = new AbortController();
  return {
    slow: true,
    async run(ctx, msg, _late, gone) {
      const text = required(msg, "text");
      const { limit = 40 } = msg;
      if (text.length > 200) throw new Error('"text" has at most 200 characters');
      if (!Number.isInteger(limit) || (limit as number) < 1 || (limit as number) > 200) throw new Error('"limit" is a number from 1 to 200');
      const stores = storesOf(ctx, msg);
      last.abort(new Error("another search was started"));
      last = new AbortController();
      return { type: "search", text, ...(await searchSessions(stores, text, limit as number, AbortSignal.any([gone, last.signal]))) };
    },
  };
}
