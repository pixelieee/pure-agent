// Which lines of memory the model wrote by itself. Only those may it correct or take out by itself: what the user typed,
// accepted or reworded is theirs. Kept beside the project's memory as hashes, so what is taken out of memory is not in here.
import { createHash } from "node:crypto";
import path from "node:path";
import { changeJson, jsonToChange } from "../common/change-file.js";
import { readMemory } from "./memory.js";
import type { MemoryLine } from "./memory-write.js";

/** More lines than a file of memory has room for; the oldest go. */
const MAX = 200;

const fileIn = (home: string, cwd: string) => path.join(path.dirname(readMemory(home, cwd)[1]!.path), "by-model.json");
const hash = ({ level, line }: MemoryLine) => createHash("sha256").update(`${level}\n${line}`).digest("hex");
const listed = (was: Record<string, unknown>) => (Array.isArray(was.lines) ? was.lines.filter((l) => typeof l === "string") : []);

/** Whether the model wrote this line, to the letter. Not when that can't be told. */
export function isByModel(home: string, cwd: string, line: MemoryLine): boolean {
  try {
    return listed(jsonToChange(fileIn(home, cwd))).includes(hash(line));
  } catch {
    return false;
  }
}

/** Note whose a line is from here on; one that goes is nobody's, so `byModel` is false. When that can't be saved it stays as it was: a new line counts as the user's. */
export function noteWriter(home: string, cwd: string, line: MemoryLine, byModel: boolean): void {
  if (!byModel && !isByModel(home, cwd, line)) return;
  try {
    changeJson(fileIn(home, cwd), (was) => {
      const others = listed(was).filter((l) => l !== hash(line));
      return { lines: byModel ? [...others, hash(line)].slice(-MAX) : others };
    });
  } catch {
    // The line itself is saved, which is what was asked for.
  }
}
