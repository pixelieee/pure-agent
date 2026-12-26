// The rules that "always" makes for shell commands, and which commands they allow. Only the commands of a short list
// (known-commands.ts), with the options listed there, are allowed with other arguments. All else is allowed only as
// written, and so is what cannot be read with certainty. In bash, a chain gets one rule for each command in it.
import { isKnownProgram, knownCommand, type KnownCommand, type KnownKind } from "./known-commands.js";
import { type ShellPart, type ShellWord, shellParts } from "./shell-parts.js";

/** What "always" remembers of a shell command. */
export type CommandRule =
  /** A known command, with any arguments that its entry in the list allows: `git diff`. */
  | { kind: "prefix"; text: string }
  /** One simple command, as written: `node --version`. It may stand in a chain. */
  | { kind: "exact"; text: string }
  /** A whole command, as written. */
  | { kind: "whole"; text: string };

/** Rules longer than this are not read before they are allowed: the command is allowed whole instead. */
const MAX_TEXT = 200;

/** The rules that "always" makes for a command. `bash`: it runs in bash, the only shell whose chains are taken apart. */
export function commandRules(command: string, bash: boolean): CommandRule[] {
  const text = command.trim();
  const whole: CommandRule[] = [{ kind: "whole", text }];
  const rules = new Map<string, CommandRule>();
  for (const part of partsOf(command, bash) ?? []) {
    const rule = ruleOf(part, bash);
    if (!rule) return whole;
    rules.set(`${rule.kind} ${rule.text}`, rule);
  }
  const all = [...rules.values()];
  return !all.length || rulesText(all).length > MAX_TEXT ? whole : all;
}

/** Rules as one line: `git diff …, echo …, node --version`. `more` marks those that allow other arguments. */
export const rulesText = (rules: readonly CommandRule[], more = "…"): string =>
  rules.map((r) => (r.kind === "prefix" ? `${r.text} ${more}` : r.text)).join(", ");

/** Whether the rules allow a command: it is one of them, or each command it chains has the rule of one. */
export function rulesAllow(rules: readonly CommandRule[], command: string, bash: boolean): boolean {
  const text = command.trim();
  if (rules.some((r) => r.kind === "whole" && r.text === text)) return true;
  const allowed = (part: ShellPart): boolean => {
    const own = ruleOf(part, bash);
    return own !== undefined && rules.some((r) => r.kind === own.kind && r.text === own.text);
  };
  return partsOf(command, bash)?.every(allowed) ?? false;
}

/**
 * Whether a command surely does no more than read files in the working directory: each command in it is a known reader, such
 * as `ls`, `grep` or `find`, with options of the list, and nothing is redirected. Git is not among them: the
 * configuration of a repository may name programs that it runs.
 */
export function onlyReads(command: string, bash: boolean): boolean {
  const reads = ({ words, piped, redirected }: ShellPart): boolean =>
    !redirected &&
    prefixOf(words, piped) !== undefined &&
    knownCommand(words.map((w) => w.text))?.command.kind === "reader" &&
    words.every((w) => !OUTSIDE.test(w.text) && !(w.glob && HIDDEN.test(w.text)) && !/^-.*[\\/]/.test(w.text));
  return partsOf(command, bash)?.every(reads) ?? false;
}

/** What every shell reads as words with spaces between them, and nothing else. */
const PLAIN = /^[\w ./\\:=+~*-]+$/;
/** Another host's file, wherever PowerShell may take it from a word (see NETWORK). */
const TWO_SLASHES = /[\\/]{2}/;

/** A word that PowerShell may pass on as two (`-f1.in` as `-f1` and `.in`). */
const SPLIT = /^-(?!-).*[.:]/;

/** The simple commands of a command; outside bash, a single one of plain words is all that is understood. */
function partsOf(command: string, bash: boolean): ShellPart[] | undefined {
  if (bash) return shellParts(command);
  const text = command.trim();
  if (!PLAIN.test(text) || TWO_SLASHES.test(text)) return undefined;
  const words = text.split(/ +/).map((word) => ({ text: word, raw: word, glob: word.includes("*") }));
  if (words.some((w) => SPLIT.test(w.raw))) return undefined;
  return [{ words, text: words.map((w) => w.raw).join(" "), piped: false, redirected: false }];
}

/** The rule for one command of a chain; undefined when it must not be allowed apart from the rest. */
function ruleOf({ words, text, piped }: ShellPart, bash: boolean): CommandRule | undefined {
  // Any other name may be a builtin that changes the shell for the commands after it.
  if (words[0].glob || !isKnownProgram(words[0].text)) return undefined;
  const prefix = prefixOf(words, piped);
  if (prefix !== undefined) return { kind: "prefix", text: prefix };
  // After a pipe, what it reads is not what was seen when it was allowed.
  return bash && !piped ? { kind: "exact", text } : undefined;
}

/** The known command that this is, when nothing in its arguments is outside the list. */
function prefixOf(words: ShellWord[], piped: boolean): string | undefined {
  const found = knownCommand(words.map((w) => w.text));
  if (!found) return undefined;
  const { command, length } = found;
  if (piped && command.kind !== "reader") return undefined;
  const { first } = command;
  const args = words.slice(first ? length + 1 : length);
  if (first && (words.length <= length || words[length].glob || !first.match.test(words[length].text))) return undefined;
  if (words.slice(0, length).some((w) => w.glob) || !argumentsAllowed(command, args)) return undefined;
  return words
    .slice(0, first?.named ? length + 1 : length)
    .map((w) => w.text)
    .join(" ");
}

function argumentsAllowed(command: KnownCommand, args: ShellWord[]): boolean {
  let options = true;
  let value = false; // the next word is the value of this option
  return args.every((word) => {
    const { text } = word;
    const isValue = value && !word.glob; // a pattern may become several words, of which only the first is the value
    value = false;
    if (!readable(word, command.kind) || (command.options !== "any" && word.glob && /^[*?[]/.test(text))) return false;
    if (command.options === "any") return true;
    if (options && text === "--") {
      options = false;
      return true;
    }
    if (text.length > 1 && text.startsWith("-")) {
      const allowed = options ? optionAllowed(command, text) : undefined;
      value = allowed === "value next";
      return allowed !== undefined;
    }
    return isValue || (typeof command.operands === "boolean" ? command.operands : command.operands.test(text));
  });
}

/** Whether an option is on the list, and whether the next word is its value; undefined when it is not. */
function optionAllowed({ options, flags, values, kind }: KnownCommand, text: string): "alone" | "value next" | undefined {
  if (options === "any") return "alone";
  const at = text.indexOf("=");
  const whole = options.get(text);
  if (whole) return whole === "next" ? "value next" : "alone";
  if (at > 0 && (options.get(text.slice(0, at)) ?? "none") !== "none") return kind === "project" && text[at + 1] === "-" ? undefined : "alone";
  if (/^-\d+[ckMG]?$/.test(text)) return "alone"; // `git log -5`, `find . -size -10k`
  if (text.startsWith("--")) return undefined;
  for (const [i, letter] of [...text.slice(1)].entries()) {
    if (values.includes(letter)) return i === text.length - 2 ? "value next" : "alone";
    if (!flags.includes(letter)) return undefined;
  }
  return "alone";
}

/** Another host's file (`//host/share`), alone or as an option's value: on Windows, only looking at it logs in there. */
const NETWORK = /^(-[^\\/]*)?[\\/]{2,}[^\\/\s]|[\\/]\?\?[\\/]|[\\/]proc([\\/]|$)|\bfile:/i;
/** A path from the root that goes up again, or into a device: where it ends cannot be told from its text. */
const UP_FROM_ROOT = /^(-[^/]*|[a-z]:)?\/(.*\/)?\.\.(\/|$)|\/dev\/(fd|std\w*)\//i;
/** What another shell or program on the way may read as more than text. */
const SPECIAL = /[$`();&|<>"\\\r\n]/;
/** Placeholders of git's formats that do more than print. */
const RUNS_IN_FORMAT = /%[-+ ]?G/;
/**
 * The same for programs that Windows may start through cmd.exe, files that hold arguments (`@file`), and patterns that
 * the program may expand itself, or that may stand for `..`.
 */
const SPECIAL_IN_PROJECT = /[%^!{}[\]]|^@|(^|\/)\.[^/]*[*?]/;
/** A path that may lie outside the project, whose code and configuration would then run. */
const OUTSIDE = /(^|=|^-[a-z])([\\/~]|[a-z]:(?!:))|(^|[\\/=]|^-[a-z])\.\.([\\/]|$)/i;

/** A pattern for names that start with a dot, which may stand for `..`. */
const HIDDEN = /(^|[\\/])\.[^\\/]*[*?[]/;

/** Whether an argument is surely what it looks like to a command of this kind. */
function readable({ text, glob }: ShellWord, kind: KnownKind): boolean {
  if (NETWORK.test(text) || UP_FROM_ROOT.test(text.replace(/[\\/](\.?[\\/])*/g, "/"))) return false;
  // A pattern among the directories of a path may stand for any of them.
  if (glob && /^[\\/]|\.\.[\\/]|^-/.test(text) && text.search(/[*?[]/) < Math.max(text.lastIndexOf("/"), text.lastIndexOf("\\"))) return false;
  switch (kind) {
    case "reader":
      return true;
    case "git":
      return !SPECIAL.test(text) && !RUNS_IN_FORMAT.test(text);
    case "project":
      return text.length <= MAX_TEXT && !SPECIAL.test(text) && !SPECIAL_IN_PROJECT.test(text) && !OUTSIDE.test(text);
  }
}
