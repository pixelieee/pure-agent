import path from "node:path";
import type { Executor } from "../types.js";

/** Path functions matching the executor's platform. */
export const pathOf = (exec: Executor) => (exec.platform === "win32" ? path.win32 : path.posix);

/** Path relative to the executor's cwd, with forward slashes. */
export const relPath = (exec: Executor, abs: string) => pathOf(exec).relative(exec.cwd, abs).split("\\").join("/") || ".";

/** Keep output within a size the model can use: head and tail, middle omitted. */
export function truncate(text: string, max = 30_000): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max * 0.6)}\n\n... [${text.length - max} characters omitted] ...\n\n${text.slice(-max * 0.4)}`;
}

export const IGNORED_DIRS = new Set([
  ".git", "node_modules", "dist", "build", "out", ".next", "__pycache__", ".venv", "venv", "target", ".idea", ".vscode",
]);

export async function* walk(exec: Executor, dir: string, signal: AbortSignal): AsyncGenerator<string> {
  let entries;
  try {
    entries = await exec.list(dir);
  } catch {
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (signal.aborted) return;
    const full = pathOf(exec).join(dir, e.name);
    // A link may lead outside the working directory: skip it unless resolve() allows it.
    if (e.symlink !== false && !(await exec.resolve(full).then(() => true, () => false))) continue;
    if (e.dir) {
      // Never into a linked dir (it could loop); its target, if inside, is walked where it is.
      if (!IGNORED_DIRS.has(e.name) && !e.symlink) yield* walk(exec, full, signal);
    } else {
      yield full;
    }
  }
}

/** Glob (`**`, `*`, `?`, `{a,b}`) to RegExp over forward-slash relative paths. */
export function globToRegExp(glob: string, ignoreCase = false): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        const slash = glob[i + 2] === "/";
        re += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else if (ch === "{") re += "(?:";
    else if (ch === "}") re += ")";
    else if (ch === ",") re += "|";
    else re += ch.replace(/[.+^$()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, ignoreCase ? "i" : "");
}

/** A pattern without "/" matches the file name at any depth. */
export function matchesGlob(relative: string, glob: string, ignoreCase = false): boolean {
  const re = globToRegExp(glob, ignoreCase);
  return glob.includes("/") ? re.test(relative) : re.test(relative.slice(relative.lastIndexOf("/") + 1));
}
