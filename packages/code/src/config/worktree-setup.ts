// What a swarm's worker goes by in a worktree of its own. It reads the project's settings there, so they have to be the ones that
// the session goes by: a guard must not be missing because nobody has committed it.
import fs from "node:fs";
import path from "node:path";
import { type HookDef, type HookSet, hookHash } from "./hooks.js";
import type { McpSet } from "./mcp.js";
import type { WorkerTrust } from "./worker-trust.js";

/** The project's settings file as text, whatever its line ends are; empty when there is none. */
function settingsIn(dir: string): string {
  try {
    return fs.readFileSync(path.join(dir, ".pure", "config.json"), "utf8").replaceAll("\r\n", "\n");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
}

/** The project's hooks that run. */
const running = (hooks: HookSet): HookDef[] => hooks.defs.filter((d) => d.source === "project" && hooks.status(d) === "runs");

/** Whether a hook names the same scripts in both directories. git may write them with other line ends than they have in the project. */
const sameIn = (d: HookDef, project: string, cwd: string): boolean => hookHash(d, project, true) === hookHash(d, cwd, true);

/** Throws when the worktree with the directory `cwd` has other settings than `project`, or another script of a hook that runs. */
export function checkWorktree(project: string, cwd: string, hooks: HookSet): void {
  if (settingsIn(project) !== settingsIn(cwd)) throw new Error(".pure/config.json is not in the last commit as it is here: commit it first");
  if (running(hooks).some((d) => !sameIn(d, project, cwd)))
    throw new Error("a hook's script is not in the last commit as it is here: commit it first");
}

/** What a worker in `cwd` runs of the project's without asking: what the session does. The user's approvals are for the project's own directory. */
export const trustIn = (project: string, cwd: string, hooks: HookSet, mcp: McpSet): WorkerTrust => ({
  mcp: mcp.defs.filter((d) => d.scope === "project" && mcp.status(d) === "starts").map((d) => d.hash),
  hooks: running(hooks).flatMap((d) => [...(hooks.id(d) ? [hooks.id(d)!] : []), ...(sameIn(d, project, cwd) ? [hookHash(d, cwd)] : [])]),
});
