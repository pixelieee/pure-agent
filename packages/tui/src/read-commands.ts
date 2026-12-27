// The bash commands that surely do no more than read files, for plan mode. Stricter than "always" (command-rules.ts): nobody has
// seen the command, so an option that follows links, takes a file or never ends is not on the list either.
import { argumentsAllowed, OUTSIDE } from "./command-rules.js";
import { knownCommand, type KnownCommand, readerWith } from "./known-commands.js";
import { type ShellWord, shellParts } from "./shell-parts.js";

/** The readers for which "always" takes more options than plan mode does. */
const STRICT: ReadonlyMap<string, KnownCommand> = new Map([
  [
    "cat",
    readerWith({
      flags: "AbeEnstTuv",
      options: "--number --number-nonblank --show-all --show-ends --show-nonprinting --show-tabs --squeeze-blank",
    }),
  ],
  ["head", readerWith({ flags: "qvz", values: "cn", options: "--bytes= --lines= --quiet --silent --verbose --zero-terminated" })],
  [
    "tail",
    // BSD's `tail +5f` goes on for ever.
    readerWith({ flags: "qvz", values: "cn", operands: /^[^+]/, options: "--bytes= --lines= --quiet --silent --verbose --zero-terminated" }),
  ],
  // Not -F, -p, --color and --group-directories-first: they look at what a link points to.
  [
    "ls",
    readerWith({
      flags: "1aAbBcCdfgGhiklmnNoqQrRsStuUvxXZ",
      options:
        "--all --almost-all --directory --full-time --human-readable --inode --no-group --numeric-uid-gid --recursive --reverse --size " +
        "--sort= --time= --time-style=",
    }),
  ],
  // Not -r: BSD's, as on macOS, and BusyBox's may follow the links that they find.
  [
    "grep",
    readerWith({
      flags: "abcEFGhHiIlLnoPqsTUvwxzZ",
      values: "ABCem",
      options:
        "--after-context= --basic-regexp --before-context= --binary-files= --byte-offset --color= --colour= --context= --count --exclude-dir= " +
        "--exclude= --extended-regexp --files-with-matches --files-without-match --fixed-strings --ignore-case --include= --initial-tab " +
        "--invert-match --label= --line-buffered --line-number --line-regexp --max-count= --no-filename --no-ignore-case --no-messages " +
        "--null --null-data --only-matching --perl-regexp --quiet --regexp= --silent --text --with-filename --word-regexp",
    }),
  ],
  [
    "find",
    readerWith({
      options:
        "-P -a -and -daystart -depth -empty -false -group -iname -inum -ipath -iregex -links -ls -maxdepth -mindepth -mmin -mount -mtime " +
        "-name -not -o -or -path -perm -print -print0 -prune -regex -regextype -size -true -type -user -xdev",
    }),
  ],
  [
    "rg",
    readerWith({
      flags: "abcFHhIilNnopPqSsUuvwx0",
      values: "ABCEdegjMmrtT",
      options:
        "--after-context= --before-context= --case-sensitive --color= --column --context= --count --count-matches --files --files-with-matches " +
        "--files-without-match --fixed-strings --glob= --heading --hidden --iglob= --ignore-case --invert-match --json --line-number " +
        "--max-columns= --max-count= --max-depth= --multiline --no-filename --no-heading --no-ignore --no-line-number --no-messages --null " +
        "--only-matching --passthru --pcre2 --replace= --smart-case --sort= --sortr= --stats --trim --type= --type-list --type-not= --vimgrep " +
        "--with-filename --word-regexp",
    }),
  ],
  ["echo", readerWith({ options: "any" })],
  ["pwd", readerWith({ flags: "LP", operands: false })],
  ["true", readerWith({ operands: false })],
  ["false", readerWith({ operands: false })],
]);
/** Those whose list is short enough as it is. Not `diff`: it follows the links in two folders. */
const AS_KNOWN = new Set(["cut", "sed", "sort", "tr", "uniq", "wc"]);

/** A pattern for names that start with a dot, which may stand for `..`. */
const HIDDEN = /(^|[\\/])\.[^\\/]*[*?[]/;

/**
 * The words of each command in `command` when all of them are known readers, such as `ls`, `grep` or `find`, with options that only
 * read, end by themselves, and follow no link; else undefined. Any word but the first may be a path. None leaves the working directory by its
 * text; where links lead is for the caller to check. Git is not among them: a repository's configuration may name programs.
 */
export function readCommands(command: string): ShellWord[][] | undefined {
  const commands = shellParts(command)?.map((part) => part.words);
  return commands?.every(onlyReads) ? commands : undefined;
}

function onlyReads(words: ShellWord[]): boolean {
  const name = words[0].text;
  const found = AS_KNOWN.has(name) ? knownCommand(words.map((w) => w.text)) : { command: STRICT.get(name), length: 1 };
  if (found?.command?.kind !== "reader") return false;
  const { first } = found.command;
  const at = found.length;
  if (first && (words.length <= at || words[at].glob || !first.match.test(words[at].text))) return false;
  const args = words.slice(first ? at + 1 : at);
  return argumentsAllowed(found.command, args) && args.every(inside);
}

/** Whether a word names nothing outside the working directory by its text: a path in an option is not looked for. */
const inside = ({ text, glob }: ShellWord): boolean => !OUTSIDE.test(text) && !(glob && HIDDEN.test(text)) && !/^-.*[\\/]/.test(text);
