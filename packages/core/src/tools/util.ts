import path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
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

/** What a walk does with the files it finds may keep the process busy; after this many ms, others get their turn. */
const BUSY_MS = 50;

/**
 * Files under `dir`, sorted, outside IGNORED_DIRS. What else the walk leaves out is counted in `skips`. An abort ends it,
 * also when the caller only computes between the files.
 */
export async function* walk(exec: Executor, dir: string, signal: AbortSignal, skips: WalkSkips = noSkips()): AsyncGenerator<string> {
  let since = performance.now();
  for await (const file of walkFrom(exec, dir, signal, 0, skips)) {
    if (performance.now() - since > BUSY_MS) {
      await nextTurn();
      if (signal.aborted) return;
      since = performance.now();
    }
    yield file;
  }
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
