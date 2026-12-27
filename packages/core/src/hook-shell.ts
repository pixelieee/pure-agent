// The shell that a hook's string command runs in when it names none, and what that shell says when the command was written for
// another one. Only Windows has a choice: bash where there is one, as for shell commands, and else Windows PowerShell.
import { startOf } from "./cut.js";
import { findShell } from "./find-shell.js";
import { hasOrElse, notForBash, POWERSHELL } from "./not-for-bash.js";

/** The shell on Windows for a string command that names none; undefined elsewhere, where it is always sh. */
export function defaultHookShell(): "bash" | "powershell" | undefined {
  if (process.platform !== "win32") return undefined;
  return findShell().name === "bash" ? "bash" : "powershell";
}

/** Why a string command that names no shell can't run on this machine, and how to write it; undefined when it can. */
export function hookProblem(command: string): string | undefined {
  return defaultHookShell() === "bash" ? notForBash(command) : undefined;
}

/** The name that bash has in its own messages for a hook that names no shell. The programs of the hook have others. */
export const HOOK_SHELL = "pure-hook";

/**
 * Whether bash may have ended because it could not read its command. It exits with 2 then, which from a hook would mean
 * "refuse". Its own lines come last, behind a warning or what the command wrote before. A hook that refuses may end with such
 * lines too, of an `eval` of its own: only `bash -n` tells.
 */
export function maybeUnreadable(code: number | null, stderr: string): boolean {
  return code === 2 && stderr.trimEnd().split("\n").at(-1)!.startsWith(`${HOOK_SHELL}: eval: `);
}

/** The name in SAMPLE. */
const SAMPLE_NAME = "pure_sample_of_none";
/**
 * Makes bash say what it says of a command that there is none of, of one with a `/`, and of a variable without a value, in this
 * order, for whatItMissed().
 */
export const SAMPLE = `${SAMPLE_NAME}; ./${SAMPLE_NAME}; echo "$${SAMPLE_NAME}"`;

/** The names of which the hook's shell says in `stderr` what `line`, one of its own, says of `sample`. */
function namesIn(stderr: string, line: string, sample: string): string[] {
  const at = line.indexOf(sample);
  const tail = line.slice(at + sample.length).trimEnd();
  const before = line.slice(0, at).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const head = new RegExp(before.replace(/\b1\b/, "\\d+"), "g");
  if (!tail) return [];
  return stderr.split("\n").flatMap((l) => {
    const said = l.trimEnd();
    const last = said.endsWith(tail) ? [...said.matchAll(head)].at(-1) : undefined; // a program may have left the line open
    return last ? [said.slice(last.index + last[0].length, said.length - tail.length)] : [];
  });
}

/** Whether the command has this text in quotes in front of a pipe, as PowerShell prints it. */
const printsText = (command: string, text: string): boolean =>
  ["'", '"'].some((q) => {
    const [before, after] = command.split(q + text + q, 2) as [string, string?];
    return after !== undefined && /^\s*\|(?!\|)/.test(after.slice(0, 100)) && !/[<>]$/.test(before.trimEnd().slice(-1));
  });

/** What a hook's shell had not, by its stderr. */
export interface Missed {
  /** A variable without a value, at which the shell ended, or an inner one of a pipe or `$(...)`. */
  variable?: string;
  /** A command that there is none of. Not when the hook has a `||`, which may be there for that. */
  command?: string;
}

/** `sample` is what bash says of SAMPLE in the same environment: its messages are translated. */
export function whatItMissed(command: string, stderr: string, sample: string): Missed {
  const own = sample.split("\n").filter((l) => l.startsWith(`${HOOK_SHELL}: `) && l.includes(SAMPLE_NAME));
  const unset = own.at(-1);
  if (!unset) return {};
  const noFile = own.find((l) => l.includes(`./${SAMPLE_NAME}`));
  const none = own.find((l) => l !== unset && l !== noFile);
  const variable = namesIn(stderr, unset, SAMPLE_NAME).find((name) => /^\S+$/.test(name));
  if (variable) return { variable: variable.replace(/^\$/, "") };
  if (hasOrElse(command)) return {};
  // Of `< FILE` bash says the same as of a command with a `/`.
  const missing = [
    ...(none ? namesIn(stderr, none, SAMPLE_NAME) : []),
    ...(noFile ? namesIn(stderr, noFile, `./${SAMPLE_NAME}`).filter((name) => printsText(command, name)) : []),
  ];
  return missing[0] === undefined ? {} : { command: missing[0] };
}

/** Why a hook failed at a variable without a value, and how to write it. */
export const unsetProblem = (name: string): string =>
  `bash has no value for $${name}: write \${${name}:-} if it may be empty, add "shell": "bash" to go on without one, or for PowerShell ${POWERSHELL}`;

/** Why a hook failed at a command that there is none of, and how to write it. */
export const missingProblem = (name: string): string =>
  `bash has no command "${startOf(name, 80)}": write || true behind one that may be missing, add "shell": "bash" to go on without it, or for PowerShell ${POWERSHELL}`;
