import { ToolError, type Tool } from "../types.js";
import { splitLines } from "./files.js";
import { matchesGlob, relPath, walk } from "./util.js";

/** `p`'s value, or undefined as soon as `signal` aborts (the read itself is left to finish). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  let onAbort!: () => void;
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([p, aborted]).finally(() => signal.removeEventListener("abort", onAbort));
}

export const glob: Tool<{ pattern: string }> = {
  name: "glob",
  description:
    "Find files by glob, e.g. 'src/**/*.ts' or '*.json' (no '/' = match file names at any depth). " +
    "Skips .git, node_modules, dist and similar.",
  permission: "read",
  inputSchema: { type: "object", properties: { pattern: { type: "string" } }, required: ["pattern"] },
  async run({ pattern }, { exec, signal }) {
    const MAX = 500;
    const out: string[] = [];
    for await (const file of walk(exec, exec.cwd, signal)) {
      const r = relPath(exec, file);
      if (matchesGlob(r, pattern, exec.platform === "win32")) out.push(r);
      if (out.length >= MAX) break;
    }
    if (!out.length) return "No files matched.";
    return out.join("\n") + (out.length >= MAX ? `\n... (stopped at ${MAX})` : "");
  },
};

export const grep: Tool<{ pattern: string; path?: string; glob?: string; ignore_case?: boolean }> = {
  name: "grep",
  description: "Search file contents with a JavaScript regex. Returns 'path:line: text'. Optionally limit to a subdirectory or file glob.",
  permission: "read",
  inputSchema: {
    type: "object",
    properties: {
      pattern: { type: "string", description: "JavaScript regular expression." },
      path: { type: "string", description: "Subdirectory to search. Default: the working directory." },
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
    const MAX = 200;
    const out: string[] = [];
    outer: for await (const file of walk(exec, await exec.resolve(p), signal)) {
      const r = relPath(exec, file);
      if (g && !matchesGlob(r, g, exec.platform === "win32")) continue;
      let text: string | undefined;
      try {
        // Lossy is fine here: grep only reads, and ASCII matches in a Latin-1 file still count.
        // Race the abort signal: a FIFO or device in the tree can block a read until something
        // writes to it, and the Executor can't tell us which entries are regular files.
        text = await untilAborted(exec.readFile(file, { lossy: true }), signal);
      } catch {
        continue;
      }
      if (text === undefined) break; // aborted
      if (text.length > 1_000_000 || text.includes("\u0000")) continue; // large or binary
      // A BOM is not part of line 1: without this, "^foo" misses a file that starts with one.
      const lines = splitLines(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
      for (let i = 0; i < lines.length; i++) {
        if (!re.test(lines[i])) continue;
        out.push(`${r}:${i + 1}: ${lines[i].length > 300 ? lines[i].slice(0, 300) + "…" : lines[i]}`);
        if (out.length >= MAX) break outer;
      }
    }
    if (!out.length) return "No matches.";
    return out.join("\n") + (out.length >= MAX ? `\n... (stopped at ${MAX})` : "");
  },
};
