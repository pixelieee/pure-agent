import type { Tool } from "../types.js";
import { edit, editsOf, ls, read, write } from "./files.js";
import { glob, grep } from "./search.js";
import { shell } from "./shell.js";

export { edit, editsOf, glob, grep, ls, read, shell, write };
export type { Replacement } from "./files.js";

/** The default: four tools, the smallest set that does real coding work. */
export const coreTools: Tool[] = [read, write, edit, shell];

/** Everything built in. */
export const allTools: Tool[] = [read, write, edit, shell, ls, glob, grep];

/** Read-only, e.g. for reviewer or researcher agents. */
export const readOnlyTools: Tool[] = [read, ls, glob, grep];

export const toolsByName: Record<string, Tool> = Object.fromEntries(allTools.map((t) => [t.name, t]));
