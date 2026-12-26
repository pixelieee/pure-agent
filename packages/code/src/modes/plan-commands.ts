// Which shell commands run in plan mode: those that surely only read files in the working directory.
import { readCommands } from "@pure-agent/tui";
import { staysInside } from "../common/links.js";
import { PATTERN, patternStays } from "../common/patterns.js";
import { projectPrograms } from "../common/project-programs.js";
import type { HookDef } from "../config/hooks.js";

/** The tools whose calls a hook may guard, while the same file can be read with a command. */
const READ_TOOLS = ["read", "grep", "glob", "ls"];
/** Variables of `rg` and older `grep` that add options to every command. */
const ADD_OPTIONS = ["RIPGREP_CONFIG_PATH", "GREP_OPTIONS"];

/** Whether a hook looks at calls that read files, but not at commands. A regular expression of the project's is not run: it may. */
function guardsReadsOnly({ source, event, matcher }: HookDef): boolean {
  if (event !== "PreToolUse" || !matcher || matcher === "*" || matcher === ".*") return false;
  const list = /^[\w.-]+(\|[\w.-]+)*$/.test(matcher);
  if (!list && source === "project") return true;
  const names = new RegExp(`^(?:${list ? matcher.replaceAll(".", "\\.") : matcher})$`);
  return READ_TOOLS.some((tool) => names.test(tool)) && !names.test("shell");
}

/**
 * The check that lets a command run in plan mode, for the working directory `cwd`; undefined when none may: outside bash, whose
 * commands alone are understood, when a hook that guards what is read would not see a command, and when PATH may name a folder
 * of the project in each directory. A program of the project's own does not run.
 */
export function planCommands(o: {
  cwd: string;
  /** See isBash. */
  bash: boolean;
  hooks: readonly HookDef[];
  env: Record<string, string | undefined>;
}): ((command: string) => boolean) | undefined {
  const ownProgram = projectPrograms(o.cwd, o.env);
  if (!o.bash || !ownProgram || o.hooks.some(guardsReadsOnly)) return undefined;
  const extraOptions = ADD_OPTIONS.some((name) => o.env[name]);
  return (command) =>
    readCommands(command)?.every(
      ([name, ...words]) =>
        !(extraOptions && (name.text === "rg" || name.text === "grep")) && !ownProgram(name.text) && words.every((word) => wordStays(o.cwd, word)),
    ) ?? false;
}

/**
 * Whether a word stays in the working directory, should it be a path. A pattern may stand only in the last part of one. In
 * quotes it is text for bash, but a program made for Windows may expand it itself.
 */
function wordStays(cwd: string, { text, glob }: { text: string; glob: boolean }): boolean {
  if (glob) return !/[\\/]/.test(text.slice(text.search(PATTERN))) && patternStays(cwd, text);
  return staysInside(cwd, text) && (process.platform !== "win32" || !PATTERN.test(text) || patternStays(cwd, text));
}
