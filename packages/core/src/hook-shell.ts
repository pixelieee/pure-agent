// The shell that a hook's string command runs in when it names none, and the signs that such a command was written for
// another one. Only Windows has a choice: bash where there is one, as for shell commands, and else Windows PowerShell.
import { findShell } from "./find-shell.js";

/** The shell on Windows for a string command that names none; undefined elsewhere, where it is always sh. */
export function defaultHookShell(): "bash" | "powershell" | undefined {
  if (process.platform !== "win32") return undefined;
  return findShell().name === "bash" ? "bash" : "powershell";
}

/** For a hook in PowerShell: there `-Command` makes 1 of a program's exit code 2, which then refuses nothing. */
const POWERSHELL = '"shell": "powershell" (with "; exit $LASTEXITCODE" at the end if a program\'s exit code 2 is to refuse)';
/** `cmd` with a switch of one slash; those before it may have two. The quote may be the end of a quoted path of cmd. */
const CMD_SWITCH = /^cmd(?:\.exe)?(["']?)(?:\s+["']?\/\/\S*)*\s+["']?\/(?!\/)/i;
/** The variables that keep Git Bash from making a path of a switch. */
const KEEPS_SWITCHES = /\bMSYS(?:_NO_PATHCONV|2_ARG_CONV_EXCL)=/;

/** Whether a bash command gives this variable a value itself. */
function sets(command: string, name: string): boolean {
  if (new RegExp(`(?:^|[^\\w$])${name}\\+?=`).test(command)) return true;
  const word = new RegExp(`\\s${name}\\b`);
  return command.split(/[;|&\n]/).some((part) => {
    const at = part.search(/\b(?:read|for|mapfile|readarray|printf\s+-v)\b/);
    return at >= 0 && word.test(part.slice(at));
  });
}

/**
 * Why bash would read a command as another one than was meant, and how to write it; undefined when it reads it as it stands.
 * It looks for a backslash outside quotes before a letter or a digit or after a drive, which bash drops, for `$env:NAME` and
 * `$input`, and for `cmd /c`, where Git Bash makes a path of the switch: cmd then does nothing, and reports success. A command
 * inside of one, `$(...)`, is read as well, but not one in quotes for another shell (`sh -c '...'`). Nobody may have approved
 * the command yet, so its time grows only as its length does.
 */
export function notForBash(command: string): string | undefined {
  const keepsSwitches = KEEPS_SWITCHES.test(command);
  const set = new Map<string, boolean>();
  let quote = "";
  /** For each `(` and `\`` that is open: which, and the quote around it. */
  const open: { by: string; quote: string }[] = [];
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    const inner = quote === "'" ? "" : ch === "$" && command[i + 1] === "(" ? "(" : ch === "`" || (ch === "(" && !quote) ? ch : "";
    if ((ch === ")" && !quote && open.at(-1)?.by === "(") || (inner === "`" && open.at(-1)?.by === "`")) quote = open.pop()!.quote;
    else if (inner) {
      open.push({ by: inner, quote });
      quote = "";
      if (ch === "$") i++;
    } else if (ch === "\\" && quote !== "'") {
      if (!quote && (/^[\p{L}\p{N}_]/u.test(command.slice(i + 1, i + 3)) || /(?:^|\W)[A-Za-z]:$/.test(command.slice(Math.max(0, i - 3), i))))
        return `bash drops the backslashes of a path or pattern without quotes: put it in quotes, write it with /, or add ${POWERSHELL}`;
      if (!quote || /[$`"\\\n]/.test(command[i + 1] ?? "")) i++; // what it quotes: in double quotes only these
    } else if (ch === "$" && quote !== "'") {
      const rest = command.slice(i, i + 9);
      if (/^\$\{?env:\w/i.test(rest)) return `bash has no $env:NAME: write $NAME, or add ${POWERSHELL}`;
      const input = /^\$(?:(input)(?!\w)|\{(input)\})/i.exec(rest);
      const name = input && (input[1] ?? input[2])!;
      if (name && !set.has(name)) set.set(name, sets(command, name));
      if (name && !set.get(name)) return `bash has no $input: a program reads the hook's input by itself, so leave it out, or add ${POWERSHELL}`;
    } else if ((ch === "c" || ch === "C") && !/[\w.$-]/.test(command[i - 1] ?? "")) {
      const end = keepsSwitches ? null : CMD_SWITCH.exec(command.slice(i, i + 200));
      if (end && end[1] === quote)
        return 'Git Bash makes a path of the switch in "cmd /c", and cmd then runs nothing: write cmd //c, or add "shell": "cmd"';
    } else if (quote) {
      if (ch === quote) quote = "";
    } else if (ch === "'" || ch === '"') quote = ch;
  }
  return undefined;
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

/** The variable in SAMPLE. */
const SAMPLE_NAME = "pure_sample_of_none";
/** A command that makes bash say that a variable has no value, for unsetVariable(). */
export const SAMPLE = `echo "$${SAMPLE_NAME}"`;

/**
 * The variable without a value at which the hook's shell, or an inner one of a pipe or `$(...)`, ended by its stderr. `sample`
 * is what bash says of SAMPLE in the same environment: its messages are translated.
 */
export function unsetVariable(stderr: string, sample: string): string | undefined {
  const line = sample.split("\n").find((l) => l.startsWith(`${HOOK_SHELL}: `) && l.includes(SAMPLE_NAME));
  if (!line) return undefined;
  const escaped = line.trimEnd().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = escaped.replace(/\b1\b/, "\\d+").replace(SAMPLE_NAME, () => "\\$?(\\S+?)");
  return new RegExp(`${pattern}\\r?$`, "m").exec(stderr)?.[1]; // not from the start of a line: a program may have left one open
}

/** Why a hook failed at a variable without a value, and how to write it. */
export const unsetProblem = (name: string): string =>
  `bash has no value for $${name}: write \${${name}:-} if it may be empty, add "shell": "bash" to go on without one, or for PowerShell ${POWERSHELL}`;
