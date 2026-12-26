// Where pure keeps its files.
import os from "node:os";
import path from "node:path";

/** pure's directory for user state: $PURE_HOME, else ~/.pure (%USERPROFILE%\.pure on Windows). */
export const pureHome = (env: Record<string, string | undefined> = process.env): string => env.PURE_HOME || path.join(os.homedir(), ".pure");

/** The home directory as `~`, a path under it as `~/…`. */
export const tilde = (p: string) => (p === os.homedir() || p.startsWith(os.homedir() + path.sep) ? "~" + p.slice(os.homedir().length) : p);
