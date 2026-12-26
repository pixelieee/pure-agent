// The shell that a hook's string command runs in when it names none, and the signs that such a command was written for
// another one. Only Windows has a choice: bash where there is one, as for shell commands, and else Windows PowerShell.
import { findShell } from "./local.js";

/** The shell on Windows for a string command that names none; undefined elsewhere, where it is always sh. */
export function defaultHookShell(): "bash" | "powershell" | undefined {
  if (process.platform !== "win32") return undefined;
  return findShell().name === "bash" ? "bash" : "powershell";
}

/**
 * Why bash would read a command as another one than was meant, and how to write it; undefined when it reads it as it stands.
 * It looks for a backslash outside quotes before a letter or a digit or after a drive, which bash drops, and for `$env:NAME`.
 */
export function notForBash(command: string): string | undefined {
  let quote = "";
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (ch === "\\" && quote !== "'") {
      if (!quote && (/^[\p{L}\p{N}_]/u.test(command.slice(i + 1, i + 3)) || /(?:^|\W)[A-Za-z]:$/.test(command.slice(Math.max(0, i - 3), i))))
        return 'bash drops the backslashes of a path without quotes: put the path in quotes, write it with /, or add "shell": "powershell"';
      i++; // what it quotes
    } else if (ch === "$" && quote !== "'" && /^\$\{?env:\w/i.test(command.slice(i, i + 7)))
      return 'bash has no $env:NAME: write $NAME, or add "shell": "powershell"';
    else if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"') quote = ch;
  }
  return undefined;
}

/** Why a string command that names no shell can't run on this machine, and how to write it; undefined when it can. */
export function hookProblem(command: string): string | undefined {
  return defaultHookShell() === "bash" ? notForBash(command) : undefined;
}

/**
 * Whether bash ended because it could not read its command. It exits with 2 then, which from a hook would mean "refuse".
 * It names `eval` instead of `-c` for a command that bashCommand() hands over in a variable.
 * Only the start of stderr counts: further on, a hook that refuses may quote such a line.
 */
export function isUnreadable(code: number | null, stderr: string): boolean {
  return code === 2 && /^\S*bash(?:\.exe)?: (?:-c|eval): line \d+: /.test(stderr);
}
