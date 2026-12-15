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

export const edit: Tool<{ path: string; old_text: string; new_text: string; replace_all?: boolean }> = {
  name: "edit",
  description:
    "Replace an exact snippet in a file. old_text must match exactly (including indentation) and be unique, " + "unless replace_all is true.",
  permission: "write",
  inputSchema: {
    type: "object",
    properties: {
      path: { type: "string", description: "Path, relative to the working directory or absolute." },
      old_text: { type: "string", description: "Exact text to replace." },
      new_text: { type: "string", description: "Replacement text." },
      replace_all: { type: "boolean", description: "Replace every occurrence." },
    },
    required: ["path", "old_text", "new_text"],
  },
  async run({ path: p, old_text, new_text, replace_all }, { exec }) {
    if (!old_text) throw new ToolError("old_text must not be empty. Use write to create a file.");
    const file = await exec.resolve(p);
    const content = await exec.readFile(file).catch((err) => {
      throw openError(p, err, `File not found: ${p}`);
    });
    // Keep the file's line endings.
    const fix = content.includes("\r\n") ? (s: string) => s.replace(/\r?\n/g, "\r\n") : (s: string) => s;
    const oldT = fix(old_text);
    const newT = fix(new_text);
    const count = content.split(oldT).length - 1;
    if (count === 0) throw new ToolError(`old_text not found in ${p}. Read the file and copy the snippet exactly.`);
    if (count > 1 && !replace_all) throw new ToolError(`old_text occurs ${count} times in ${p}. Add context to make it unique, or set replace_all.`);
    await exec.writeFile(file, replace_all ? content.split(oldT).join(newT) : content.replace(oldT, () => newT));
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
