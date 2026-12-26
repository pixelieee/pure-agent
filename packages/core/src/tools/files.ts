import { ToolError, type Executor, type Tool } from "../types.js";
import { relPath, truncate } from "./util.js";

/** Change a file in several steps while no other agent does (Executor.lock). */
async function holding<T>(exec: Executor, file: string, signal: AbortSignal, change: () => Promise<T>): Promise<T> {
  let release: (() => Promise<void>) | undefined;
  try {
    release = await exec.lock?.(file, signal);
  } catch (err) {
    throw signal.aborted ? new ToolError("Cancelled: the user interrupted.") : err;
  }
  try {
    return await change();
  } finally {
    await release?.();
  }
}

/** The ToolError for a file read/edit can't open: say why when we know, without leaking the absolute path. */
function openError(p: string, err: unknown, fallback: string): ToolError {
  if (err instanceof ToolError) return new ToolError(`${p}: ${err.message}`);
  if ((err as NodeJS.ErrnoException)?.code === "EISDIR") return new ToolError(`${p} is a directory. Use ls to list it.`);
  return new ToolError(fallback);
}

/**
 * The lines of a text, as read, write and grep count them: a final newline ends the last line
 * instead of starting an empty one, and an empty text has none. "1\n2\n3\n" is 3 lines, "\n" is 1.
 */
export function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

const BOM = "\uFEFF";

export const read: Tool<{ path: string; offset?: number; limit?: number }> = {
  name: "read",
  description:
    "Read a text file. Lines are prefixed with their 1-based number and a tab. " +
    "Use offset/limit to page through large files (default: first 2000 lines). " +
    "A result over 30,000 characters keeps its start and end, with the number of characters left out.",
  permission: "read",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path, relative to the working directory or absolute." },
      offset: { type: "integer", minimum: 1, description: "1-based line to start from." },
      limit: { type: "integer", minimum: 1, description: "Maximum number of lines." },
    },
    required: ["path"],
  },
  async run({ path: p, offset = 1, limit = 2000 }, { exec }) {
    const file = await exec.resolve(p);
    const text = await exec.readFile(file).catch((err) => {
      throw openError(p, err, `File not found or unreadable: ${p}`);
    });
    // A BOM is not part of line 1 (grep skips it too); edit and write keep it in the file.
    const lines = splitLines(text.startsWith(BOM) ? text.slice(1) : text);
    if (!lines.length) return "(empty file)";
    if (offset > lines.length) {
      throw new ToolError(`offset ${offset} is past the end of ${p}, which has ${lines.length} line${lines.length === 1 ? "" : "s"}.`);
    }
    const slice = lines.slice(offset - 1, offset - 1 + limit);
    const width = String(offset + slice.length).length;
    let out = slice.map((l, i) => `${String(offset + i).padStart(width)}\t${l}`).join("\n");
    const rest = lines.length - (offset - 1 + slice.length);
    if (rest > 0) out += `\n... (${rest} more lines; use offset to continue)`;
    return truncate(out);
  },
};

export const write: Tool<{ path: string; content: string }> = {
  name: "write",
  description: "Create a file, or overwrite one completely. Prefer edit for changing part of an existing file.",
  permission: "write",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path, relative to the working directory or absolute." },
      content: { type: "string", description: "The complete file contents." },
    },
    required: ["path", "content"],
  },
  async run({ path: p, content }, { exec, signal }) {
    const file = await exec.resolve(p);
    return holding(exec, file, signal, async () => {
      const existed = await exec.exists(file);
      // read hides a BOM and CRLF line endings, so the model can't copy them into content: keep what the file had.
      const old = existed ? await exec.readFile(file, { lossy: true }).catch(() => "") : "";
      const bom = old.startsWith(BOM) && !content.startsWith(BOM) ? BOM : "";
      // Not for a script with a #! line: with CRLF there, Linux and macOS can't start it, and this would keep it so.
      const crlf = allCrlf(old) && !content.includes("\r\n") && content.includes("\n") && !content.startsWith("#!");
      await exec.writeFile(file, bom + (crlf ? content.replaceAll("\n", "\r\n") : content));
      const n = splitLines(content).length;
      return `${existed ? "Overwrote" : "Created"} ${relPath(exec, file)} (${n} line${n === 1 ? "" : "s"}${crlf ? ", CRLF line endings kept" : ""}).`;
    });
  },
};

/** Whether a text has line endings and all of them are CRLF. */
const allCrlf = (text: string): boolean => text.includes("\r\n") && !/(^|[^\r])\n/.test(text);

/** One replacement of an edit call. */
export interface Replacement {
  old_text: string;
  new_text: string;
  replace_all?: boolean;
}

/** An edit call's replacements: its `edits`, or the single flat one (`old_text`, `new_text`) older calls carry. */
export function editsOf(input: unknown): Replacement[] {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  if (Array.isArray(o.edits)) return o.edits as Replacement[];
  return typeof o.old_text === "string" ? [{ old_text: o.old_text, new_text: String(o.new_text ?? ""), replace_all: o.replace_all === true }] : [];
}

/** A text with every line ending as LF, and which of them were CRLF: `crlf[i]` is 1 when the LF at `lf[i]` was one. */
function endingsOf(text: string): { lf: string; crlf: Uint8Array } {
  const lf = text.replaceAll("\r\n", "\n");
  const crlf = new Uint8Array(lf.length);
  let n = 0;
  for (let at = text.indexOf("\r\n"); at >= 0; at = text.indexOf("\r\n", at + 2)) crlf[at - n++] = 1;
  return { lf, crlf };
}

/** Lines of the old text times lines of the new one that linesReplaced compares at most: a table of 16 MB. */
const DIFF_CELLS = 4_000_000;

/** For each line of `now`, the line of `was` it is or replaces; an added line goes with the one before it. */
function linesReplaced(was: string[], now: string[]): number[] {
  const kept = new Map<number, number>();
  // Most lines are the same at the start and the end; in between, the longest common subsequence says which are.
  let top = 0;
  while (top < was.length && top < now.length && was[top] === now[top]) kept.set(top, top++);
  let m = was.length;
  let n = now.length;
  while (m > top && n > top && was[m - 1] === now[n - 1]) kept.set(--n, --m);
  // Past the limit, the lines in between go by their position instead.
  const old = (m - top) * (n - top) <= DIFF_CELLS ? was.slice(top, m) : [];
  const mid = now.slice(top, n);
  // common[i * w + j]: its length for old from i on and mid from j on.
  const w = mid.length + 1;
  const common = new Uint32Array((old.length + 1) * w);
  for (let i = old.length - 1; i >= 0; i--)
    for (let j = mid.length - 1; j >= 0; j--)
      common[i * w + j] = old[i] === mid[j] ? common[(i + 1) * w + j + 1] + 1 : Math.max(common[(i + 1) * w + j], common[i * w + j + 1]);
  for (let i = 0, j = 0; i < old.length && j < mid.length; ) {
    if (old[i] === mid[j]) kept.set(top + j++, top + i++);
    else if (common[(i + 1) * w + j] >= common[i * w + j + 1]) i++;
    else j++;
  }
  const next: number[] = []; // for each line of now, the next kept line of was
  for (let j = now.length - 1, k = was.length; j >= 0; j--) next[j] = k = kept.get(j) ?? k;
  let i = -1;
  return now.map((_, j) => {
    if (kept.has(j) || i + 1 < next[j]) i = kept.get(j) ?? i + 1;
    return Math.max(0, i);
  });
}

/** How an error calls the old text of a replacement. */
const nameOf = (edits: readonly Replacement[], i: number): string => (edits.length > 1 ? `edits[${i}].old_text` : "old_text");

/** The text of the file `p` with all replacements made, and how many there were. Throws a ToolError when one can't be. */
function replaced(content: string, edits: readonly Replacement[], p: string): { text: string; count: number } {
  // Match with every line ending as LF: read doesn't show which a line has, and one file may mix them.
  const { lf, crlf } = endingsOf(content);
  const ending = (at: number) => (crlf[at] ? "\r\n" : "\n");
  const unchanged = (from: number, to?: number) => lf.slice(from, to).replace(/\n/g, (_, i: number) => ending(from + i));
  const last = lf.lastIndexOf("\n");
  let nl = -1;
  /** The new text of a span, each line ending as the one it replaces. Call it for the spans in order. */
  const replacement = (at: number, to: number, text: string): string => {
    if (last < 0 || !text.includes("\n")) return text;
    const was = lf.slice(at, to).split("\n");
    const now = text.split(/\r?\n/);
    const end = now.pop()!; // it has no ending of its own here
    // After a final newline comes the start of the line behind the snippet: not one of the lines replaced.
    if (was.length > 1 && was[was.length - 1] === "") was.pop();
    const endings: string[] = [];
    let from = at;
    for (const line of was) {
      // The ending of the snippet's last line comes after the snippet, and at the end of the file there may be none.
      // `nl` is kept between calls, so many matches in one long line do not each search to its end.
      if (nl < from) nl = from > last ? last : lf.indexOf("\n", from);
      endings.push(ending(nl));
      from += line.length + 1;
    }
    const same = endings.every((e) => e === endings[0]);
    const of = same ? [] : linesReplaced(was, end ? [...now, end] : now);
    return now.map((line, i) => line + endings[same ? 0 : of[i]]).join("") + end;
  };
  const spans: { at: number; end: number; text: string; i: number }[] = [];
  let count = 0;
  edits.forEach((e, i) => {
    const oldT = e.old_text.replaceAll("\r\n", "\n");
    const text = String(e.new_text ?? "");
    const found: number[] = [];
    for (let at = lf.indexOf(oldT); at >= 0; at = lf.indexOf(oldT, at + oldT.length)) found.push(at);
    if (!found.length) throw new ToolError(`${nameOf(edits, i)} not found in ${p}. Read the file and copy the snippet exactly.`);
    if (found.length > 1 && !e.replace_all)
      throw new ToolError(`${nameOf(edits, i)} occurs ${found.length} times in ${p}. Add context to make it unique, or set replace_all.`);
    for (const at of e.replace_all ? found : found.slice(0, 1)) spans.push({ at, end: at + oldT.length, text, i });
    count += e.replace_all ? found.length : 1;
  });
  spans.sort((a, b) => a.at - b.at);
  let out = "";
  let pos = 0;
  for (const [k, s] of spans.entries()) {
    if (k > 0 && s.at < spans[k - 1].end)
      throw new ToolError(`edits[${spans[k - 1].i}] and edits[${s.i}] overlap in ${p}. Merge them into one edit.`);
    out += unchanged(pos, s.at) + replacement(s.at, s.end, s.text);
    pos = s.end;
  }
  out += unchanged(pos);
  if (out === content && edits.some((e) => e.old_text !== e.new_text))
    throw new ToolError(`Nothing would change in ${p}: edit keeps each line's ending. Use a shell command to convert line endings.`);
  return { text: out, count };
}

export const edit: Tool<{ path: string; edits?: Replacement[]; old_text?: string; new_text?: string; replace_all?: boolean }> = {
  name: "edit",
  description:
    "Replace exact snippets in a file. Each old_text must match exactly (including indentation) and be unique, unless " +
    "replace_all is true. All edits are matched against the file as it was before the call, must not overlap, and are " +
    "applied together or not at all. To change several places in one file, use one call with several edits.",
  permission: "write",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path, relative to the working directory or absolute." },
      edits: {
        type: "array",
        minItems: 1,
        items: {
          type: "object",
          properties: {
            old_text: { type: "string", description: "Exact text to replace." },
            new_text: { type: "string", description: "Replacement text." },
            replace_all: { type: "boolean", description: "Replace every occurrence." },
          },
          required: ["old_text", "new_text"],
        },
      },
    },
    required: ["path", "edits"],
  },
  async run(input, { exec, signal }) {
    const p = input.path;
    const edits = editsOf(input);
    if (!edits.length) throw new ToolError("edits must contain at least one replacement.");
    edits.forEach((e, i) => {
      if (!e.old_text) throw new ToolError(`${nameOf(edits, i)} must not be empty. Use write to create a file.`);
    });
    const file = await exec.resolve(p);
    return holding(exec, file, signal, async () => {
      const content = await exec.readFile(file).catch((err) => {
        throw openError(p, err, `File not found: ${p}`);
      });
      const { text, count } = replaced(content, edits, p);
      await exec.writeFile(file, text);
      return `Edited ${relPath(exec, file)} (${count} replacement${count > 1 ? "s" : ""}).`;
    });
  },
};

export const ls: Tool<{ path?: string }> = {
  name: "ls",
  description:
    "List a directory (non-recursive). Directories end with '/'. " +
    "A listing over 30,000 characters keeps its start and end, with the number of characters left out.",
  permission: "read",
  inputSchema: {
    type: "object",
    properties: { path: { type: "string", description: "Default: the working directory." } },
  },
  async run({ path: p = "." }, { exec }) {
    const dir = await exec.resolve(p);
    const entries = await exec.list(dir).catch(() => {
      throw new ToolError(`Not a readable directory: ${p}`);
    });
    entries.sort((a, b) => Number(b.dir) - Number(a.dir) || a.name.localeCompare(b.name));
    return truncate(entries.map((e) => (e.dir ? `${e.name}/` : e.name)).join("\n")) || "(empty)";
  },
};
