// Which shell commands run in plan mode: those that surely only read files in the working directory.
import { readCommands } from "@pure-agent/tui";
import { contentStaysInside, staysInside } from "../common/links.js";
import { projectPrograms } from "../common/project-programs.js";
import type { HookDef } from "../config/hooks.js";

/** The tools whose calls a hook may guard, while the same file can be read with a command. */
const READ_TOOLS = ["read", "grep", "glob", "ls"];
/** Variables of `rg` and older `grep` that add options to every command. */
const ADD_OPTIONS = ["RIPGREP_CONFIG_PATH", "GREP_OPTIONS"];
/** `grep -r`, also among other options. BSD's, as on macOS, may follow the links that it finds. */
const RECURSIVE = /^-([^-].*)?r|^--rec/;

/**
 * Whether a hook looks at calls that read files, but not at commands. A regular expression of the project's is not run: it may.
 * One of Claude Code's settings never runs in pure, so it guards nothing.
 */
function guardsReadsOnly({ source, event, matcher, enabled }: HookDef): boolean {
  if (source === "claude" || enabled === false || event !== "PreToolUse" || !matcher || matcher === "*" || matcher === ".*") return false;
  const list = /^[\w.-]+(\|[\w.-]+)*$/.test(matcher);
  if (!list && source === "project") return true;
  const names = new RegExp(`^(?:${list ? matcher.replaceAll(".", "\\.") : matcher})$`);
  return READ_TOOLS.some((tool) => names.test(tool)) && !names.test("shell");
}

/**
 * Gives the check that lets a command run in plan mode, for the working directory `cwd`, as the hooks are when it is asked for;
 * undefined when none may: on Windows, where
 * the programs of a bash read one path in several ways; outside bash, whose commands alone are understood; when a hook that
 * guards what is read would not see a command; and when PATH may name a folder of the project in each directory. A program of
 * the project's own does not run.
 */
export function planCommands(o: {
  cwd: string;
  /** See isBash. */
  bash: boolean;
  hooks: () => readonly HookDef[];
  /** Default: this one. */
  platform?: NodeJS.Platform;
  env: Record<string, string | undefined>;
}): () => ((command: string) => boolean) | undefined {
  const platform = o.platform ?? process.platform;
  const ownProgram = platform === "win32" || !o.bash ? undefined : projectPrograms(o.cwd, o.env);
  if (!ownProgram) return () => undefined;
  const extraOptions = ADD_OPTIONS.some((name) => o.env[name]);
  const check = (command: string): boolean =>
    readCommands(command)?.every(
      ([name, ...words]) =>
        !(extraOptions && (name.text === "rg" || name.text === "grep")) &&
        !(platform !== "linux" && name.text === "grep" && words.some(({ text }) => RECURSIVE.test(text))) &&
        !ownProgram(name.text) &&
        words.every((word) => (word.glob ? patternStays : staysInside)(o.cwd, word.text)),
    ) ?? false;
  return () => (o.hooks().some(guardsReadsOnly) ? undefined : check);
}

/** A pattern may stand for anything in its folder that begins as it does. One among the folders of a path is not followed. */
function patternStays(cwd: string, pattern: string): boolean {
  const from = pattern.search(/[*?[]/);
  const end = pattern.lastIndexOf("/", from) + 1;
  return !pattern.includes("/", from) && contentStaysInside(cwd, pattern.slice(0, end) || ".", pattern.slice(end, from));
}
