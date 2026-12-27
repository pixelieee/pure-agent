import path from "node:path";
import { endOf, startOf } from "../cut.js";
import type { DirEntry, Executor } from "../types.js";

/** Path functions matching the executor's platform. */
export const pathOf = (exec: Executor) => (exec.platform === "win32" ? path.win32 : path.posix);

/** Path relative to the executor's cwd, with forward slashes. */
export const relPath = (exec: Executor, abs: string) => pathOf(exec).relative(exec.cwd, abs).split("\\").join("/") || ".";

/** "1 file", "3 files". */
export const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/**
 * Keep output within a size the model can use: head and tail, middle omitted. `length`: how long the output was, when
 * `text` is already without a part of its middle.
 */
export function truncate(text: string, max = 30_000, length = text.length): string {
  if (text.length <= max) return text;
  const [start, end] = [startOf(text, max * 0.6), endOf(text, max * 0.4)];
  return `${start}\n\n... [${count(length - start.length - end.length, "character")} omitted] ...\n\n${end}`;
}

export const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "out",
  ".next",
  "__pycache__",
  ".venv",
  "venv",
  "target",
  ".idea",
  ".vscode",
]);

/** Walks stop this deep: an executor that reports a linked dir as a plain dir could loop forever. */
export const MAX_DEPTH = 64;

/** What a walk left out besides IGNORED_DIRS, counted so a tool can say so. */
export interface WalkSkips {
  /** Directories that could not be listed. */
  unreadable: number;
  /** Links that resolve() refused: their target is outside the working directory. */
  outside: number;
  /** Directories not entered because they are MAX_DEPTH levels down. */
  deep: number;
}

export const noSkips = (): WalkSkips => ({ unreadable: 0, outside: 0, deep: 0 });

/** A walk's skips in words, for a tool's closing note. */
export function describeSkips(s: WalkSkips): string[] {
  const out: string[] = [];
  if (s.unreadable) out.push(count(s.unreadable, "unreadable directory", "unreadable directories"));
  if (s.outside) out.push(count(s.outside, "link", "links") + " leading outside the working directory");
  if (s.deep) out.push(count(s.deep, "directory", "directories") + ` ${MAX_DEPTH} levels down`);
  return out;
}

/** A closing line such as "[skipped 2 binary files; stopped at 200 matches]", or "" when there is nothing to say. */
export function closingNote(skipped: readonly string[], other: readonly string[] = []): string {
  const parts = [...(skipped.length ? [`skipped ${skipped.join(", ")}`] : []), ...other];
  return parts.length ? `\n[${parts.join("; ")}]` : "";
}

/** Files under `dir`, sorted, outside IGNORED_DIRS. What else the walk leaves out is counted in `skips`. */
export async function* walk(exec: Executor, dir: string, signal: AbortSignal, skips: WalkSkips = noSkips()): AsyncGenerator<string> {
  yield* walkFrom(exec, dir, signal, 0, skips);
}

async function* walkFrom(exec: Executor, dir: string, signal: AbortSignal, depth: number, skips: WalkSkips): AsyncGenerator<string> {
  let entries: DirEntry[];
  try {
    entries = await exec.list(dir);
  } catch {
    skips.unreadable++;
    return;
  }
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    if (signal.aborted) return;
    const full = pathOf(exec).join(dir, e.name);
    // A link may lead outside the working directory: skip it unless resolve() allows it. Without
    // the symlink flag every entry is checked.
    if (
      e.symlink !== false &&
      !(await exec.resolve(full).then(
        () => true,
        () => false,
      ))
    ) {
      skips.outside++;
      continue;
    }
    if (e.dir) {
      // Not into a dir flagged as a link (it could loop; an inside target is walked where it is).
      // An unflagged linked dir is entered, so the depth cap ends any loop.
      if (IGNORED_DIRS.has(e.name) || e.symlink) continue;
      if (depth < MAX_DEPTH) yield* walkFrom(exec, full, signal, depth + 1, skips);
      else skips.deep++;
    } else {
      yield full;
    }
  }
}

/** Where a glob's braces are that have a partner. */
function bracePairs(glob: string): Set<number> {
  const open: number[] = [];
  const pairs = new Set<number>();
  for (let i = 0; i < glob.length; i++) {
    if (glob[i] === "{") open.push(i);
    else if (glob[i] === "}" && open.length) pairs.add(open.pop()!).add(i);
  }
  return pairs;
}

/** Glob (`**`, `*`, `?`, `{a,b}`) to RegExp over forward-slash relative paths. A brace without its partner is a brace. */
export function globToRegExp(glob: string, ignoreCase = false): RegExp {
  const pairs = bracePairs(glob);
  let re = "";
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    const ch = glob[i];
    if (ch === "*") {
      if (glob[i + 1] === "*") {
        const slash = glob[i + 2] === "/";
        re += slash ? "(?:.*/)?" : ".*";
        i += slash ? 2 : 1;
      } else re += "[^/]*";
    } else if (ch === "?") re += "[^/]";
    else if (ch === "{" && pairs.has(i)) {
      re += "(?:";
      depth++;
    } else if (ch === "}" && pairs.has(i)) {
      re += ")";
      depth--;
    } else if (ch === "," && depth) re += "|";
    else re += ch.replace(/[.+^$(){}|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`, ignoreCase ? "i" : "");
}

/** The patterns between the commas outside braces; none when there is no such comma. */
function listed(glob: string): string[] {
  const pairs = bracePairs(glob);
  const items: string[] = [];
  let from = 0;
  let depth = 0;
  for (let i = 0; i < glob.length; i++) {
    if (pairs.has(i)) depth += glob[i] === "{" ? 1 : -1;
    else if (glob[i] === "," && !depth) {
      items.push(glob.slice(from, i));
      from = i + 1;
    }
  }
  return from ? [...items, glob.slice(from)].map((item) => item.trim()) : [];
}

/**
 * Whether the glob, or one of a list of globs, matches the path. A comma outside braces may be part of a name (`a,b.txt`) or
 * separate the globs of a list (`*.ts,*.js`): both are tried. A glob without "/" matches the file name at any depth.
 */
export function matchesGlob(relative: string, glob: string, ignoreCase = false): boolean {
  const name = relative.slice(relative.lastIndexOf("/") + 1);
  return [glob, ...listed(glob)].some((one) => globToRegExp(one, ignoreCase).test(one.includes("/") ? relative : name));
}
