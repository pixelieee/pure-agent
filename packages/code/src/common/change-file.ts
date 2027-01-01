// Changing a file of the user's that an editor, or another pure, may change at the same time: the change goes by what the
// file holds just before it is written, and a version says which text somebody has read. There is no lock: of two changes in the
// very same moment one can be lost.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readText } from "./read-text.js";
import { replaceFile } from "./replace-file.js";

/** The text of a file; undefined when there is none. Throws the file system's error. */
export function textOf(file: string): string | undefined {
  try {
    return readText(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

/** Stands for a text, to tell whether a file still has it; null for no file. */
export const versionOf = (text: string | undefined): string | null => (text === undefined ? null : createHash("sha256").update(text).digest("hex"));

/** versionOf() of what a file has now; null also for one that can't be read. */
export function versionIn(file: string): string | null {
  try {
    return versionOf(textOf(file));
  } catch {
    return null;
  }
}

/** Maximum time (ms) to keep retrying when the file changes underneath. */
const MAX_WAIT_MS = 1_500;

const PAUSE = new Int32Array(new SharedArrayBuffer(4));

function pause(ms: number): void {
  if (ms > 0) Atomics.wait(PAUSE, 0, 0, ms);
}

/**
 * Put `change(text)` in place of the file's text, whole or not at all; `text` is undefined when there is no file, and then
 * one private to the user is made. `change` is called again with a short random pause (within a 1.5 s limit) when the file
 * has changed meanwhile, and throws if it keeps changing. Throws a message for the user when `version` is given and is not
 * that of the text any more, and what `change` throws; nothing is written then.
 */
export function changeFile(file: string, change: (text: string | undefined) => string, version?: string | null): void {
  const deadline = performance.now() + MAX_WAIT_MS;
  for (let attempt = 1; ; attempt++) {
    const text = textOf(file);
    if (version !== undefined && versionOf(text) !== version)
      throw new Error(`${file} has changed since it was read; nothing was saved: read it again, then try again`);
    const data = Buffer.from(change(text), "utf8");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    if (replaceFile(file, data, { mode: 0o600, orInPlace: true, still: () => textOf(file) === text })) return;
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new Error(`${file} kept changing while saving; nothing was saved: try again`);
    const cap = Math.min(40, 2 << Math.min(attempt, 4));
    pause(Math.min(remaining, Math.floor(Math.random() * cap) + 1));
    if (performance.now() >= deadline) throw new Error(`${file} kept changing while saving; nothing was saved: try again`);
  }
}

/**
 * The same for a file that holds a JSON object, which `change` gets as it is, with the fields that pure does not know or
 * cannot use; empty when there is no file. One that can't be read as such is left alone: a new file would lose what is in it.
 */
export function changeJson(file: string, change: (was: Record<string, unknown>) => Record<string, unknown>, version?: string | null): void {
  changeFile(file, (text) => `${JSON.stringify(change(objectIn(file, text)), null, 2)}\n`, version);
}

/** What such a file holds, to go by before it is changed. Throws like changeJson when it can't be read. */
export const jsonToChange = (file: string): Record<string, unknown> => objectIn(file, textOf(file));

function objectIn(file: string, text: string | undefined): Record<string, unknown> {
  if (text === undefined) return {};
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    // Said below.
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    throw new Error(`${file} does not hold a JSON object; nothing was saved, so nothing in it is lost: fix or move it, then try again`);
  return raw as Record<string, unknown>;
}
