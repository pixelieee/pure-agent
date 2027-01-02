// A limit on how long a piece of work may hold up the program. A regular expression can take longer than anyone waits, and
// while it runs nothing else does: no key is read, and no stop is heard.
import { type Context, createContext, Script } from "node:vm";

const call = new Script("work()");
/** Made at the first use: where the work is called from, since only a script can be given a limit. */
let context: Context | undefined;

/** Do `work`, which waits for nothing, and end it after `ms`: true when it came to its end. What it throws is thrown. */
export function endsWithin(ms: number, work: () => void): boolean {
  context ??= createContext({});
  context.work = work;
  try {
    call.runInContext(context, { timeout: ms });
    return true;
  } catch (err) {
    if ((err as { code?: unknown } | null)?.code === "ERR_SCRIPT_EXECUTION_TIMEOUT") return false;
    throw err;
  } finally {
    context.work = undefined;
  }
}
