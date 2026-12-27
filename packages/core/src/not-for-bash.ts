// Reads a hook's command as bash does, as far as is needed to tell one that was written for PowerShell or cmd.

import { startOf } from "./cut.js";

/** For a hook in PowerShell: there `-Command` makes 1 of a program's exit code 2, which then refuses nothing. */
export const POWERSHELL = '"shell": "powershell" (with "; exit $LASTEXITCODE" at the end if a program\'s exit code 2 is to refuse)';
/** `cmd` with a switch of one slash; those before it may have two. The quote may be the end of a quoted path of cmd. */
const CMD_SWITCH = /^cmd(?:\.exe)?(["']?)(?:\s+["']?\/\/\S*)*\s+["']?\/(?!\/)/i;
/** The variables that keep Git Bash from making a path of a switch. */
const KEEPS_SWITCHES = /\bMSYS(?:_NO_PATHCONV|2_ARG_CONV_EXCL)=/;
/** A command of PowerShell, verb and noun: any with two capitals, `Get-Content`, and those that hooks use most in any case. */
const CMDLETS = [/^[A-Z][A-Za-z]+-[A-Z][A-Za-z]+(?![\w./\\(=-])/, /^(?:get|select|out|write|convertfrom|convertto)-[a-z]+(?![\w./\\(=-])/i];
/** `type` with words that are no options, in front of a pipe. bash has a `type` of its own, which tells what a command is. */
const TYPE = /^type((?:[ \t]+(?!-)(?:"[^"]*"|'[^']*'|[^\s|;&<>()"']+))+)[ \t]*\|(?!\|)/i;
/** A parameter of PowerShell behind a name that both shells know: Git Bash's own program ends there, and gives a pipe nothing. */
const PARAMETER = new RegExp(
  "^(?:cat|cp|diff|ls|mv|ps|rm|sleep|sort|tee)[ \\t](?:\"[^\"]*\"|'[^']*'|[^|;&\\n\"')`])*?(?<=[ \\t])-" +
    "(?:Append|Depth|Descending|Destination|Directory|Encoding|ErrorAction|Exclude|File|FilePath|Filter|Force|Include|LiteralPath|" +
    "Name|Path|Property|Raw|Recurse|Seconds|Tail|TotalCount|Unique|Wait)(?![\\w-])",
);
/** `where` with a condition: Windows has a program of that name, which looks for files. */
const WHERE = /^where[ \t]*(?:\{|\S+[ \t]+-(?:eq|ne|gt|ge|lt|le|like|notlike|match|notmatch)\b)/i;
/** The words of bash after which a command starts. */
const BEFORE_COMMAND = new Set(["if", "then", "else", "elif", "while", "until", "do", "time", "!", "{"]);

/** What stands between two brackets, or outside of all. */
interface Part {
  /** What opened it: `(`, `$(`, a backquote or `${`; and the quote around it. */
  by: string;
  quote: string;
  /** `[[ ... ]]`, `x=(...)` or `${...}`: no commands. */
  words: boolean;
  /** Up to the `)` of a pattern of `case`. */
  pattern: boolean;
}

/** Whether a bash command gives this variable a value itself. */
function sets(command: string, name: string): boolean {
  if (new RegExp(`(?:^|[^\\w$])${name}\\+?=`).test(command)) return true;
  const word = new RegExp(`\\s${name}\\b`);
  return command.split(/[;|&\n]/).some((part) => {
    const at = part.search(/\b(?:read|for|mapfile|readarray|printf\s+-v)\b/);
    return at >= 0 && word.test(part.slice(at));
  });
}

/** Why the command that starts `text` is not one of bash. */
function otherCommand(text: string): string | undefined {
  const cmdlet = CMDLETS.map((c) => c.exec(text.slice(0, 80))?.[0]).find(Boolean);
  if (cmdlet) return `${cmdlet} is a command of PowerShell: add ${POWERSHELL}, write it for bash, or add "shell": "bash" if it is a program of yours`;
  const other = PARAMETER.exec(text)?.[0] ?? WHERE.exec(text)?.[0];
  if (other)
    return `"${startOf(other, 80)}" is written for PowerShell: add ${POWERSHELL}, write it for bash, or add "shell": "bash" if it is meant so`;
  if (/[./\\]/.test(TYPE.exec(text)?.[1] ?? "")) return `bash prints no file with "type": write cat FILE, or add ${POWERSHELL}`;
  return undefined;
}

/** `problem` is what notForBash() returns, `orElse` whether the command has a `||` outside quotes. */
function scan(command: string): { problem?: string; orElse: boolean } {
  const keepsSwitches = KEEPS_SWITCHES.test(command);
  const set = new Map<string, boolean>();
  const around: Part[] = [];
  let part: Part = { by: "", quote: "", words: false, pattern: false };
  let quote = ""; // `'`, `"` or, of `$'...'`, `$'`
  let orElse = false;
  let start = true; // a command may start here
  let escaped = -1; // where the last character is that a backslash quotes
  const enter = (by: string, words: boolean) => {
    around.push(part);
    part = { by, quote, words, pattern: false };
    quote = "";
    start = true;
  };
  const leave = () => {
    quote = part.quote;
    part = around.pop()!;
    start = false;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    // A quoted line break is none: what counts is what stands before its backslash.
    const before = i === 0 ? "\n" : escaped !== i - 1 ? command[i - 1]! : command[i - 1] === "\n" ? (command[i - 3] ?? "\n") : "x";
    if (!quote && part.by !== "${" && (/[\s;|&(]/.test(before) || (start && /[)`]/.test(before)))) {
      if (ch === "#") {
        while (i + 1 < command.length && command[i + 1] !== "\n" && !(part.by === "`" && command[i + 1] === "`")) i++;
        continue;
      }
      if (/[A-Za-z[\]{!]/.test(ch)) {
        const text = command.slice(i, i + 1000);
        const word = /^[^\s;|&()<>"'`$\\]+/.exec(text.slice(0, 80))![0];
        if (word === "]]") part.words = false;
        else if (part.pattern) part.pattern = word !== "esac";
        else if (start && !part.words) {
          const problem = otherCommand(text);
          if (problem) return { problem, orElse };
          part.words = word === "[[";
          part.pattern = word === "case";
          start = BEFORE_COMMAND.has(word);
        }
      }
    }
    if (ch === "\\" && quote !== "'") {
      if (!quote && (/^[\p{L}\p{N}_]/u.test(command.slice(i + 1, i + 3)) || /(?:^|\W)[A-Za-z]:$/.test(command.slice(Math.max(0, i - 3), i)))) {
        const problem = `bash drops the backslashes of a path or pattern without quotes: put it in quotes, write it with /, or add ${POWERSHELL}`;
        return { problem, orElse };
      }
      if (quote !== '"' || /[$`"\\\n]/.test(command[i + 1] ?? "")) escaped = ++i; // in double quotes it quotes only these
      if (command[i] !== "\n") start = false;
    } else if (ch === "`" && !quote.endsWith("'")) {
      if (part.by === "`") leave();
      else enter(ch, false);
    } else if (ch === "$" && !quote.endsWith("'")) {
      const rest = command.slice(i, i + 9);
      if (/^\$\{?env:\w/i.test(rest)) return { problem: `bash has no $env:NAME: write $NAME, or add ${POWERSHELL}`, orElse };
      const input = /^\$(?:(input)(?!\w)|\{(input)\})/i.exec(rest);
      const name = input && (input[1] ?? input[2])!;
      if (name && !set.has(name)) set.set(name, sets(command, name));
      if (name && !set.get(name))
        return { problem: `bash has no $input: a program reads the hook's input by itself, so leave it out, or add ${POWERSHELL}`, orElse };
      start = false;
      if (rest[1] === "(") enter("$(", false);
      else if (rest[1] === "{" && !quote)
        enter("${", true); // in double quotes nothing in it opens or closes a quote of its own
      else if (rest[1] === "'" && !quote) quote = "$'";
      if (/^\$[({]/.test(rest) || quote === "$'") i++;
    } else if ((ch === "c" || ch === "C") && !/[\w.$-]/.test(before)) {
      const end = keepsSwitches ? null : CMD_SWITCH.exec(command.slice(i, i + 200));
      if (end && end[1] === quote) {
        const problem = 'Git Bash makes a path of the switch in "cmd /c", and cmd then runs nothing: write cmd //c, or add "shell": "cmd"';
        return { problem, orElse };
      }
    } else if (quote) {
      if (ch === quote.at(-1)) quote = "";
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      start = false;
    } else if (part.by === "${") {
      if (ch === "}") leave();
    } else if (ch === "(") {
      enter(ch, part.words || part.pattern || before === "=");
    } else if (ch === ")") {
      const ends = part.pattern ? "" : part.by;
      if (ends.endsWith("(")) leave();
      if (ends !== "$(") {
        start = part.pattern || before === "("; // after a pattern, also one in brackets, or after `name()`
        part.pattern = false;
      }
    } else if (/[;|&\n]/.test(ch)) {
      start = true;
      if (ch === "|" && before === "|" && !part.words) orElse = true;
      if (before === ";" && /[;&]/.test(ch)) part.pattern = true; // `;;` and `;&` stand only in a `case`
    } else if (!/[\sA-Za-z[\]{!]/.test(ch)) start = false;
  }
  return { orElse };
}

/**
 * Why bash would read a command as another one than was meant, and how to write it; undefined when it reads it as it stands.
 * It looks for a backslash outside quotes before a letter or a digit or after a drive, which bash drops, for `$env:NAME` and
 * `$input`, for `cmd /c`, where Git Bash makes a path of the switch: cmd then does nothing, and reports success, and for commands
 * of PowerShell, its parameters on names that bash has too, and `type FILE |`, which give a pipe nothing. A command inside of one, `$(...)`, is read as well, but not one in
 * quotes for another shell (`sh -c '...'`). Nobody may have approved the command yet, so its time grows only as its length does.
 */
export const notForBash = (command: string): string | undefined => scan(command).problem;

/** Whether a command says with `||` what to do when a part of it fails. */
export const hasOrElse = (command: string): boolean => scan(command).orElse;
