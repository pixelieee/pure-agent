// A limit on how long a piece of work may hold up the program. A regular expression can take longer than anyone waits, and
// while it runs nothing else does: no key is read, and no stop is heard.
import { type Context, createContext, Script } from "node:vm";

const call = new Script("work()");
/** Made at the first use: where the work is called from, since only a script can be given a limit. */
let context: Context | undefined;

/**
 * What `work` gives, or undefined when it was not done within `ms`. It waits for nothing, and may be cut off anywhere, so it
 * changes nothing outside of itself. What it throws is thrown.
 */
export function within<T>(ms: number, work: () => T): { value: T } | undefined {
  context ??= createContext({});
  let done: { value: T } | undefined;
  context.work = () => {
    done = { value: work() };
  };
  try {
    call.runInContext(context, { timeout: ms });
  } catch (err) {
    // Node says this too when the work came to its end just then: it is done all the same.
    if ((err as { code?: unknown } | null)?.code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw err;
  } finally {
    context.work = undefined;
  }
  return done;
}
