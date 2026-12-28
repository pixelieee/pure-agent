// Adding a line to a memory file, and taking it out again. For what the user typed or accepted, and for what the model
// keeps by itself where it may (session/remember-tool.ts). A line that can't be saved as it should be is not saved at all, and the error says why.
import fs from "node:fs";
import path from "node:path";
import { changeFile, textOf } from "../common/change-file.js";
import { inside } from "../common/repo-root.js";
import { hasSecret } from "../common/secret-text.js";
import { JOINER, MEMORY_LIMIT, type MemoryFile, readMemory } from "./memory.js";

/** The longest text of one line, in characters. */
const MAX_TEXT = 500;

export interface MemoryLine {
  level: MemoryFile["level"];
  /** As it stands in the file: `- 2026-12-27: the text`. */
  line: string;
}

/** Characters that show nothing or steer the screen. */
const UNSEEN = new RegExp(`(?!\\ufe0f|${JOINER})[\\p{Cc}\\p{Cf}\\p{Cs}\\p{Co}\\p{Default_Ignorable_Code_Point}]`, "gu");

/** The text of a line as it is kept: on one line, and nothing in it that can't be seen. Throws when it can't be kept. */
export function memoryText(text: string): string {
  const kept = text.replace(/\s+/g, " ").replace(UNSEEN, "").trim();
  if (!kept) throw new Error("nothing to remember: the text is empty");
  if (kept.length > MAX_TEXT) throw new Error(`not saved: over ${MAX_TEXT} characters; one fact or preference at a time`);
  if (hasSecret(kept.replace(/[\u200c\u200d]/g, "")))
    throw new Error(
      "not saved: this looks like a key, a password or another secret, and memory goes to the model's provider with every conversation. Say where it is kept instead",
    );
  return kept;
}

/** The day as it stands before a line. */
export const day = (d: Date): string => [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
/** What a line of a file says, without its mark and its date. */
export const textIn = (line: string): string => line.replace(/^\s*(?:[-*]\s+)?(?:\d{4}-\d\d-\d\d:\s*)?/, "").trimEnd();

const says = (all: string, kept: string) => all.split(/\r?\n/).some((l) => textIn(l) === kept);

/** Whether a line of the file has this text, whatever its date. */
export const saidIn = (file: string, kept: string): boolean => says(textOf(file) ?? "", kept);

/** The lines of a level's file that say this, to the letter; none when it can't be read. */
export function linesSaying(home: string, cwd: string, level: MemoryFile["level"], kept: string): MemoryLine[] {
  try {
    const lines = textAt(home, cwd, level).split(/\r?\n/);
    return lines.filter((l) => textIn(l) === kept).map((line) => ({ level, line }));
  } catch {
    return [];
  }
}

/** What `said` can mean when somebody names a line by it: the words as they are, or without a mark and a date before them. */
export const sayings = (said: string): string[] => [...new Set([said.trim(), textIn(said.trim())])].filter(Boolean);

const textAt = (home: string, cwd: string, level: MemoryFile["level"]) => textOf(readMemory(home, cwd).find((f) => f.level === level)!.path) ?? "";

/** Whether the file of a level says this now; not when it can't be read. */
export function saysIt(home: string, cwd: string, level: MemoryFile["level"], kept: string): boolean {
  try {
    return says(textAt(home, cwd, level), kept);
  } catch {
    return false;
  }
}

/** Whether a line stands in its file, to the letter; also when that can't be read. */
export function hasLine(home: string, cwd: string, { level, line }: MemoryLine): boolean {
  try {
    return textAt(home, cwd, level).split(/\r?\n/).includes(line);
  } catch {
    return true;
  }
}

/** The file of a level, when it can be written. Throws for the user when it can't. */
export function writableFile(home: string, cwd: string, level: MemoryFile["level"]): string {
  const f = readMemory(home, cwd).find((f) => f.level === level)!;
  if (f.problem && f.given === f.text) throw new Error(`not saved: ${f.path} ${f.problem}`);
  const [root, dir] = [path.resolve(home), path.dirname(path.resolve(f.path))];
  // Of a folder that is still to be made (see changeFile) the part that is there: nothing is to be made behind a link.
  let there = dir;
  while (there !== root && !fs.lstatSync(there, { throwIfNoEntry: false })) there = path.dirname(there);
  const isLinkOut = () => !fs.existsSync(there) || !inside(fs.realpathSync.native(root), fs.realpathSync.native(there));
  if (there !== root && isLinkOut()) throw new Error(`not saved: ${there} is a link out of pure's folder`);
  return f.path;
}

/** Add `text` with today's date to the end of a file. Throws for the user, with the file as it was, when that can't be. */
export function addToMemory(home: string, cwd: string, level: MemoryFile["level"], text: string, now = new Date()): MemoryLine {
  const kept = memoryText(text);
  const line = `- ${day(now)}: ${kept}`;
  const file = writableFile(home, cwd, level);
  changeFile(file, (was = "") => {
    if (says(was, kept)) throw new Error(`nothing to save: ${file} says that already`);
    const end = was.includes("\r\n") ? "\r\n" : "\n";
    const next = `${was}${!was || was.endsWith("\n") ? "" : end}${line}${end}`;
    const [has, over] = [Buffer.byteLength(was), Buffer.byteLength(next) - MEMORY_LIMIT];
    if (over > 0)
      throw new Error(
        `not saved: ${file} is full. It has ${has.toLocaleString("en-US")} of ${MEMORY_LIMIT.toLocaleString("en-US")} bytes: take out what no longer counts, ${over} bytes or more, then try again`,
      );
    return next;
  });
  return { level, line };
}

/** A line that was taken out, and how many lines of the file stood before it. */
export interface RemovedLine extends MemoryLine {
  at: number;
}

function removeLine(was: string, file: string, line: string): { text: string; at: number } {
  const lines = was.split(/(?<=\n)/);
  const at = lines.map((l) => l.replace(/\r?\n$/, "")).lastIndexOf(line);
  if (at < 0) throw new Error(`nothing to take back: ${file} has no such line any more`);
  return { text: lines.filter((_, i) => i !== at).join(""), at };
}

function insertLine(was: string, line: string, at: number, end = was.includes("\r\n") ? "\r\n" : "\n"): string {
  const lines = was.split(/(?<=\n)/).filter(Boolean);
  const before = lines.slice(0, at).join("");
  return `${before}${!before || before.endsWith("\n") ? "" : end}${line}${end}${lines.slice(at).join("")}`;
}

/** Take a line out of a file: the last one that is `line` to the letter. Throws when there is none. */
export function removeFromMemory(home: string, cwd: string, { level, line }: MemoryLine): RemovedLine {
  const file = writableFile(home, cwd, level);
  let from = 0;
  changeFile(file, (was = "") => {
    const out = removeLine(was, file, line);
    from = out.at;
    return out.text;
  });
  return { level, line, at: from };
}

/**
 * Put `text`, with today's date, in the place of the line that says `old`, or take that line out when there is no text.
 * `old` is the line, with or without its date; one that is not the model's by `isOwn` is left alone. Throws, with the file as it was, when that can't be.
 */
export function replaceInMemory(
  home: string,
  cwd: string,
  level: MemoryFile["level"],
  old: string,
  text: string | undefined,
  isOwn: (line: MemoryLine) => boolean,
  now = new Date(),
): { removed: RemovedLine; added?: MemoryLine } {
  const line = text === undefined ? undefined : `- ${day(now)}: ${memoryText(text)}`;
  const file = writableFile(home, cwd, level);
  let removed: RemovedLine | undefined;
  changeFile(file, (was = "") => {
    const lines = was.split(/(?<=\n)/);
    const texts = lines.map(textIn);
    // The words as they are first: a date can be a part of what a line says.
    const at = sayings(old).reduce((found, s) => (found < 0 ? texts.lastIndexOf(s) : found), -1);
    if (at < 0) throw new Error(`not changed: ${file} has no line that says this`);
    const found = lines[at]!.replace(/\r?\n$/, "");
    if (!isOwn({ level, line: found }))
      throw new Error(`not changed: that line is the user's, and only they change it. Tell them which one, and that they can do it in ${file}`);
    const rest = lines.filter((_, i) => i !== at).join("");
    if (line && says(rest, textIn(line))) throw new Error(`nothing to save: ${file} says that already`);
    removed = { level, line: found, at };
    if (line) lines[at] = lines[at]!.replace(/^.*/, () => line);
    else lines.splice(at, 1);
    const next = lines.join("");
    const over = Buffer.byteLength(next) - MEMORY_LIMIT;
    if (over > 0 && Buffer.byteLength(next) > Buffer.byteLength(was)) throw new Error(`not saved: ${file} is full, by ${over} bytes`);
    return next;
  });
  return { removed: removed!, ...(line ? { added: { level, line } } : {}) };
}

/**
 * Put a line back that removeFromMemory took out, as it was and at its place, or at the end of a file that is shorter by now.
 * Nothing is checked that was no reason to take it out, such as its length: the user had it there.
 */
export function restoreToMemory(home: string, cwd: string, { level, line, at }: RemovedLine): void {
  if (!line.trim() || line.includes("\n")) throw new Error("not saved: what is put back is one line of a file");
  changeFile(writableFile(home, cwd, level), (was = "") => insertLine(was, line, at));
}

/**
 * Take `added` out and put `removed` back in its place in one write, unless the file already says what `removed` did.
 * Returns whether `removed` was put back. Throws, with the file as it was, when that can't be.
 */
export function swapInMemory(home: string, cwd: string, added: MemoryLine, removed: RemovedLine): boolean {
  if (!removed.line.trim() || removed.line.includes("\n")) throw new Error("not saved: what is put back is one line of a file");
  const file = writableFile(home, cwd, added.level);
  let restored = false;
  changeFile(file, (was = "") => {
    const end = was.includes("\r\n") ? "\r\n" : "\n";
    const { text } = removeLine(was, file, added.line);
    restored = !says(text, textIn(removed.line));
    return restored ? insertLine(text, removed.line, removed.at, end) : text;
  });
  return restored;
}
