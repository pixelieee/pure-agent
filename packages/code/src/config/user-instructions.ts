// The user's own instruction file, which every project's tasks are given: reading it whole, and writing it. Which file it
// is goes by the rule of core's instructions.ts.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { changeFile, textOf, versionOf } from "../common/change-file.js";

/** Far more than the model is given of it. */
const MAX_BYTES = 1024 * 1024;

/** Throws for a text that could not be read again. */
function checkSize(text: string): void {
  if (Buffer.byteLength(text) > MAX_BYTES) throw new Error("not saved: the text is over 1 MiB");
}

const tooLong = (file: string): boolean => (fs.statSync(file, { throwIfNoEntry: false })?.size ?? 0) > MAX_BYTES;

export interface UserInstructions {
  file: string;
  /** Empty when there is no file. */
  text: string;
  /** Names this text for a change (see versionOf); null when there is no file. */
  version: string | null;
}

/**
 * The file that counts: `<home>/AGENTS.md`, or `~/.agents/AGENTS.md` when only that one says something. Throws a message for
 * the user when it is not a text in UTF-8 of at most 1 MiB: written back, it would lose something.
 */
export function readUserInstructions(home: string, userHome = os.homedir()): UserInstructions {
  const own = path.join(home, "AGENTS.md");
  const says = (file: string) => tooLong(file) || !!textOf(file)?.trim();
  const shared = path.join(userHome, ".agents", "AGENTS.md");
  const file = !says(own) && says(shared) ? shared : own;
  if (tooLong(file)) throw new Error(`${file} is over 1 MiB: change it in an editor`);
  const text = textOf(file);
  if (text === undefined) return { file, text: "", version: null };
  const bytes = fs.readFileSync(file);
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(`${file} is not in UTF-8: change it in an editor`);
  }
  return { file, text, version: versionOf(text) };
}

/** Put `text` in its place, when it still is what `version` names. Throws as readUserInstructions and changeFile do. */
export function saveUserInstructions(home: string, text: string, version: string | null, userHome = os.homedir()): UserInstructions {
  checkSize(text);
  const { file } = readUserInstructions(home, userHome);
  // The byte order mark that some editors look for is no part of the text; it stays.
  const mark = fs.existsSync(file) && fs.readFileSync(file, "utf8").startsWith("\ufeff") ? "\ufeff" : "";
  checkSize(mark + text);
  changeFile(file, () => mark + text, version);
  return readUserInstructions(home, userHome);
}
