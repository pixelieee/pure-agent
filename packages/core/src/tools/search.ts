import { setImmediate as soon } from "node:timers/promises";
import { startOf } from "../cut.js";
import { ToolError, type Tool } from "../types.js";
import { splitLines } from "./files.js";
import { globMatcher } from "./glob-match.js";
import { within } from "./time-limit.js";
import { closingNote, count, describeSkips, IGNORED_DIRS, noSkips, relPath, walk } from "./util.js";

/** `p`'s value, or undefined as soon as `signal` aborts (the read itself is left to finish). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  p.catch(() => {}); // one that fails after the stop is of no interest any more
  if (signal.aborted) return Promise.resolve(undefined);
  let onAbort!: () => void;
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([p, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

/** Let the program go on: timers, keys and a stop have their turn. Node looks at them only after the first one of these. */
async function nextTurn(): Promise<void> {
  await soon();
  await soon();
}

const GLOB_MAX = 500;
const GREP_MAX = 200;
const LINE_MAX = 300;
const FILE_MAX = 1_000_000;
/** So much is read before the pattern is looked for in it: a limit on the time costs about 0.2 ms, too much for every file. */
const BATCH = { files: 50, chars: 1_000_000 };
/** How long the program stands still for a batch at most, in ms; a plain pattern takes a few. After that each file is searched alone. */
const BATCH_MS = 100;
/** How long it may take in one file, in ms, before that is left. */
const PATTERN_MS = 1_000;
/** After so many files that were left, the search ends: the pattern is slow everywhere. */
const SLOW_MAX = 3;
/** A file that was read, by its path as it is shown. */
interface Text {
  path: string;
  text: string;
}
/** What a search of some files gives: the lines, how many of them were cut, and whether there were more. */
interface Found {
  lines: string[];
  cut: number;
  more: boolean;
}
/** Read once, when the module loads: the tool list must not change within a session. */
const IGNORED = [...IGNORED_DIRS].join(", ");
const INTERRUPTED = "interrupted, so the results are partial";

export const glob: Tool<{ pattern: string }> = {
  name: "glob",
  description:
    "Find files by glob, e.g. 'src/**/*.ts' or '*.json' (no '/' = match file names at any depth). " +
    `Returns at most ${GLOB_MAX} paths. Does not enter ${IGNORED}. ` +
    "A last line in brackets says what else it skipped and whether it stopped early.",
  permission: "read",
  inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
  async run({ pattern }, { exec, signal }) {
    const matches = globMatcher(pattern, exec.platform === "win32");
    const out: string[] = [];
    const skips = noSkips();
    let more = false;
    for await (const file of walk(exec, exec.cwd, signal, skips)) {
      const r = relPath(exec, file);
      if (!matches(r)) continue;
      // One past the limit, so "stopped" is said only when there is more.
      if (out.length >= GLOB_MAX) {
        more = true;
        break;
      }
      out.push(r);
    }
    const stopped = [...(more ? [`stopped at ${GLOB_MAX} files`] : []), ...(signal.aborted ? [INTERRUPTED] : [])];
    return (out.length ? out.join("\n") : "No files matched.") + closingNote(describeSkips(skips), stopped);
  },
};

export const grep: Tool<{ pattern: string; path?: string; glob?: string; ignore_case?: boolean }> = {
  name: "grep",
  description:
    `Search file contents with a JavaScript regex. Returns 'path:line: text', at most ${GREP_MAX} matches; ` +
    `lines over ${LINE_MAX} characters are cut. Optionally limit to a subdirectory, a file, or a file glob. ` +
    `Skips binary files, files over ${FILE_MAX.toLocaleString("en-US")} characters, and the directories ${IGNORED}. ` +
    "A last line in brackets says what it skipped or cut and whether it stopped early.",
  permission: "read",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "JavaScript regular expression." },
      path: { type: "string", description: "Subdirectory or file to search. Default: the working directory." },
      glob: { type: "string", description: "Only files matching this glob, e.g. '*.ts'." },
      ignore_case: { type: "boolean" },
    },
    required: ["pattern"],
  },
  async run({ pattern, path: p = ".", glob: g, ignore_case }, { exec, signal }) {
    let re: RegExp;
    try {
      re = new RegExp(pattern, ignore_case ? "i" : "");
    } catch (err) {
      throw new ToolError(`Invalid regex: ${(err as Error).message}`);
    }
    const wanted = g ? globMatcher(g, exec.platform === "win32") : () => true;
    const root = await exec.resolve(p);
    const skips = noSkips();
    const isDir = await exec.list(root).then(
      () => true,
      () => false,
    );
    if (!isDir && !(await exec.exists(root))) throw new ToolError(`No such file or directory: ${p}`);
    const files = isDir ? walk(exec, root, signal, skips) : [root];
    const out: string[] = [];
    let binary = 0;
    let large = 0;
    let unreadable = 0;
    let cutLines = 0;
    let more = false;
    const slow: string[] = [];
    let batch: Text[] = [];
    let chars = 0;
    /** The lines with the pattern in some files, as many as there is room for. */
    const look = (texts: readonly Text[]): Found => {
      const lines: string[] = [];
      let cut = 0;
      for (const { path, text } of texts)
        for (const [i, line] of splitLines(text).entries()) {
          if (!re.test(line)) continue;
          // One past the limit, so "stopped" is said only when there is more.
          if (out.length + lines.length >= GREP_MAX) return { lines, cut, more: true };
          const long = line.length > LINE_MAX;
          if (long) cut++;
          lines.push(`${path}:${i + 1}: ${long ? `${startOf(line, LINE_MAX)}…` : line}`);
        }
      return { lines, cut, more: false };
    };
    const take = (found: Found) => {
      out.push(...found.lines);
      cutLines += found.cut;
      more = found.more;
    };
    /** Look for the pattern in what was read; false when the search is over. */
    const match = async (): Promise<boolean> => {
      const texts = batch;
      batch = [];
      chars = 0;
      const all = within(BATCH_MS, () => look(texts));
      if (all) {
        take(all.value);
        return !more;
      }
      for (const one of texts) {
        await nextTurn();
        if (signal.aborted) return false;
        const its = within(PATTERN_MS, () => look([one]));
        if (its) take(its.value);
        else slow.push(one.path);
        if (more || slow.length >= SLOW_MAX) return false;
      }
      return true;
    };
    for await (const file of files) {
      const r = relPath(exec, file);
      if (!wanted(r)) continue;
      let text: string | undefined;
      try {
        // Lossy is fine here: grep only reads, and ASCII matches in a Latin-1 file still count.
        // Race the abort signal: a FIFO or device in the tree can block a read until something
        // writes to it, and the Executor can't tell us which entries are regular files.
        text = await untilAborted(exec.readFile(file, { lossy: true }), signal);
      } catch {
        unreadable++;
        continue;
      }
      if (text === undefined) break; // aborted
      if (text.length > FILE_MAX) {
        large++;
        continue;
      }
      if (text.includes("\u0000")) {
        binary++;
        continue;
      }
      // A BOM is not part of line 1: without this, "^foo" misses a file that starts with one.
      batch.push({ path: r, text: text.charCodeAt(0) === 0xfeff ? text.slice(1) : text });
      chars += text.length;
      if ((batch.length >= BATCH.files || chars >= BATCH.chars) && !(await match())) break;
    }
    if (batch.length) await match();
    const skipped = [
      ...(binary ? [count(binary, "binary file")] : []),
      ...(large ? [`${count(large, "file")} over ${FILE_MAX.toLocaleString("en-US")} characters`] : []),
      ...(unreadable ? [count(unreadable, "unreadable file")] : []),
      ...describeSkips(skips),
    ];
    const other = [
      ...(cutLines ? [`${count(cutLines, "line")} cut at ${LINE_MAX} characters`] : []),
      ...(more ? [`stopped at ${GREP_MAX} matches`] : []),
      ...(slow.length ? [`${count(slow.length, "file")} not searched, the pattern took over ${PATTERN_MS / 1000} s there: ${slow.join(", ")}`] : []),
      ...(slow.length >= SLOW_MAX ? [`stopped after ${SLOW_MAX} such files`] : []),
      ...(signal.aborted ? [INTERRUPTED] : []),
    ];
    return (out.length ? out.join("\n") : "No matches.") + closingNote(skipped, other);
  },
};
