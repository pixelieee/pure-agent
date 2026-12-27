// Memory: facts and preferences that later conversations are given, in two files of the user's (memory-write.ts adds to
// them), one for all projects and one for each. They lie in pure's own folder, never in a repository, so nobody else gets them and nobody else's
// repository brings any. The model gets them with the instruction files (core's instructions.ts), and hears of an edit
// the same way.
import fs from "node:fs";
import path from "node:path";
import type { InstructionFile, InstructionLoader } from "@pure-agent/core";
import { versionOf } from "../common/change-file.js";
import { mainRepo } from "../common/main-repo.js";
import { quotedNotes } from "../common/quoted.js";
import { projectName } from "../common/project-name.js";
import { inside } from "../common/repo-root.js";
import { safe } from "../common/terminal-text.js";

/** What the model gets of each file at most, in bytes. */
export const MEMORY_LIMIT = 4 * 1024;
/** Longer files are not read at all. */
const MAX_BYTES = 1024 * 1024;

const n = (bytes: number) => bytes.toLocaleString("en-US");

export interface MemoryFile {
  /** For all projects, or for this one. */
  level: "global" | "project";
  path: string;
  /** All of it; empty when there is no file or it can't be used. */
  text: string;
  /** Size of the file; 0 when there is none. */
  bytes: number;
  /** What the model gets: the whole lines from the start that fit into MEMORY_LIMIT. */
  given: string;
  /** Why the file, or a part of it, is not given; said after its path. */
  problem?: string;
}

/** The whole lines from the start of a text that fit into the limit. */
function fitting(text: string): string {
  let [end, left] = [0, MEMORY_LIMIT];
  for (const line of text.split(/(?<=\n)/)) {
    left -= Buffer.byteLength(line);
    if (left < 0) break;
    end += line.length;
  }
  return text.slice(0, end);
}

/** One file. Never throws: what is wrong with it is its problem. */
function readOne(home: string, level: MemoryFile["level"], file: string): MemoryFile {
  const none: MemoryFile = { level, path: file, text: "", bytes: 0, given: "" };
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) return fs.lstatSync(file, { throwIfNoEntry: false }) ? { ...none, problem: "is a link to nothing" } : none;
    if (!stat.isFile()) return { ...none, problem: "is not a regular file, so nothing of it is used" };
    if (!inside(fs.realpathSync.native(home), fs.realpathSync.native(file)))
      return { ...none, bytes: stat.size, problem: "is a link to a file outside pure's folder, so nothing of it is used" };
    if (stat.size > MAX_BYTES) return { ...none, bytes: stat.size, problem: "is over 1 MiB, so nothing of it is used" };
    const data = fs.readFileSync(file);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(data); // without a byte order mark
    } catch {
      return { ...none, bytes: data.length, problem: "is not in UTF-8, so nothing of it is used" };
    }
    const given = fitting(text);
    return {
      ...none,
      text,
      bytes: data.length,
      given,
      ...(given === text
        ? {}
        : {
            problem: `is over ${n(MEMORY_LIMIT)} bytes: the model gets the lines that fit, ${n(Buffer.byteLength(given))} of ${n(data.length)} bytes`,
          }),
    };
  } catch (err) {
    return { ...none, problem: `can't be read (${(err as NodeJS.ErrnoException).code})` };
  }
}

/** Both files as they are now, the global one first. `home` is pure's folder, `cwd` where it runs. */
export const readMemory = (home: string, cwd: string): MemoryFile[] => [
  readOne(home, "global", path.join(home, "memory.md")),
  readOne(home, "project", path.join(home, "projects", projectName(mainRepo(cwd)), "memory.md")),
];

/** A character that joins or parts two others, as Persian, Hindi and composed emoji need it; nowhere else, as it can't be seen. */
export const JOINER = "(?<=[^\\x00-\\x7f\\s\\u200c\\u200d])[\\u200c\\u200d](?=[^\\x00-\\x7f\\s\\u200c\\u200d])";
const JOINERS = new RegExp(`(${JOINER})`, "u");

/** Text that stays what it is, notes: no tag in it ends its section or starts another, and control characters are in sight. */
const harmless = (text: string) =>
  quotedNotes(
    text
      .replaceAll("\r\n", "\n")
      .split(JOINERS)
      .map((part, i) => (i % 2 ? part : safe(part)))
      .join(""),
  );

/** A file as the model gets it; none when it says nothing. */
function toModel({ level, path, text, bytes, given }: MemoryFile): InstructionFile[] {
  if (!text.trim()) return [];
  const cut = given !== text;
  const all = harmless(given) + (cut ? `[The rest is over the limit of ${n(MEMORY_LIMIT)} bytes and is left out.]\n` : "");
  return [
    {
      path,
      scope: level === "global" ? "user" : "project",
      kind: "memory",
      text: all,
      bytes,
      hash: versionOf(all)!,
      ...(cut ? { truncated: true } : {}),
    },
  ];
}

/** The instruction files that `load` finds, and after them the memory as `read` has it then. */
export function withMemory(load: InstructionLoader, read: () => MemoryFile[]): InstructionLoader {
  return async (exec, signal) => {
    const found = await load(exec, signal);
    return { ...found, files: [...found.files, ...read().flatMap(toModel)] };
  };
}
