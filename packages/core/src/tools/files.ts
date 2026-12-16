import { ToolError, type Tool } from "../types.js";
import { relPath, truncate } from "./util.js";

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
  async run({ path: p, content }, { exec }) {
    const file = await exec.resolve(p);
    const existed = await exec.exists(file);
    // read hides a BOM, so the model can't copy it into content: keep the one the file had.
    const hadBom =
      existed &&
      !content.startsWith(BOM) &&
      (await exec.readFile(file, { lossy: true }).then(
        (t) => t.startsWith(BOM),
        () => false,
      ));
    await exec.writeFile(file, hadBom ? BOM + content : content);
    const n = splitLines(content).length;
    return `${existed ? "Overwrote" : "Created"} ${relPath(exec, file)} (${n} line${n === 1 ? "" : "s"}).`;
  },
};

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
  async run(input, { exec }) {
    const p = input.path;
    const edits = editsOf(input);
    if (!edits.length) throw new ToolError("edits must contain at least one replacement.");
    const name = (i: number) => (edits.length > 1 ? `edits[${i}].old_text` : "old_text");
    edits.forEach((e, i) => {
      if (!e.old_text) throw new ToolError(`${name(i)} must not be empty. Use write to create a file.`);
    });
    const file = await exec.resolve(p);
    const content = await exec.readFile(file).catch((err) => {
      throw openError(p, err, `File not found: ${p}`);
    });
    // Keep the file's line endings.
    const fix = content.includes("\r\n") ? (s: string) => s.replace(/\r?\n/g, "\r\n") : (s: string) => s;
    const spans: { at: number; end: number; text: string; i: number }[] = [];
    let count = 0;
    edits.forEach((e, i) => {
      const oldT = fix(e.old_text);
      const text = fix(String(e.new_text ?? ""));
      const found: number[] = [];
      for (let at = content.indexOf(oldT); at >= 0; at = content.indexOf(oldT, at + oldT.length)) found.push(at);
      if (!found.length) throw new ToolError(`${name(i)} not found in ${p}. Read the file and copy the snippet exactly.`);
      if (found.length > 1 && !e.replace_all)
        throw new ToolError(`${name(i)} occurs ${found.length} times in ${p}. Add context to make it unique, or set replace_all.`);
      for (const at of e.replace_all ? found : found.slice(0, 1)) spans.push({ at, end: at + oldT.length, text, i });
      count += e.replace_all ? found.length : 1;
    });
    spans.sort((a, b) => a.at - b.at);
    let out = "";
    let pos = 0;
    for (const [k, s] of spans.entries()) {
      if (k > 0 && s.at < spans[k - 1].end)
        throw new ToolError(`edits[${spans[k - 1].i}] and edits[${s.i}] overlap in ${p}. Merge them into one edit.`);
      out += content.slice(pos, s.at) + s.text;
      pos = s.end;
    }
    await exec.writeFile(file, out + content.slice(pos));
    return `Edited ${relPath(exec, file)} (${count} replacement${count > 1 ? "s" : ""}).`;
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
