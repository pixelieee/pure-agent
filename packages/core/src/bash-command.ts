// Handing a command to bash or sh so that it arrives as it is written. On Windows an argument does not: Git's bash takes one
// without a space apart, makes one backslash of two, and cuts it after some 8,000 characters without an error. There the
// command travels in a variable of the environment.
import path from "node:path";
import { envVar } from "./programs.js";

const VARIABLE = "PURE_COMMAND";
/**
 * Runs what is in the variable, which the command itself no longer sees. Fails in a shell that did not get the variable.
 * The line after it keeps the shell there: it runs its last command in its own place, and when that is a script, nothing
 * would link the programs below it to the one that pure started, and a stop would miss them (see windows-tree.ts).
 */
const RUN = `eval "unset ${VARIABLE};\${${VARIABLE}?the shell did not get its command}"\n#`;

export interface BashCommand {
  args: string[];
  /** To be added to the environment of the shell. */
  env: Record<string, string>;
}

/** Whether `program` is the bash.exe of Windows that starts WSL. It gets no variables of ours. */
export function isWslBash(program: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const file = path.win32.normalize(program).toLowerCase();
  if (/\\(windows\\(system32|sysnative)|microsoft\\windowsapps)\\bash\.exe$/.test(file)) return true;
  const windows = envVar(env, "SystemRoot") ?? envVar(env, "windir");
  const root = windows && path.win32.normalize(windows).replace(/\\+$/, "").toLowerCase();
  return !!root && (file === `${root}\\system32\\bash.exe` || file === `${root}\\sysnative\\bash.exe`);
}

/** How `program`, the path of a bash or another shell with `-c`, is told to run `command`. */
export function bashCommand(command: string, program: string, platform: NodeJS.Platform = process.platform): BashCommand {
  const byVariable = platform === "win32" && /^(ba|da|k|z)?sh(\.exe)?$/i.test(path.win32.basename(program)) && !isWslBash(program);
  return byVariable ? { args: ["-c", RUN], env: { [VARIABLE]: command } } : { args: ["-c", command], env: {} };
}
