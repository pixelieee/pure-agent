// Splits a bash command into the simple commands it chains, for the "always" rules (command-rules.ts). It knows a small,
// certain part of bash: words, quotes, `&&`, `||`, `;`, `|`, newlines, and output thrown away. It gives up on all else, as
// a wrong split would run a command that nobody has allowed.

/** A word as the program gets it: `text` without its quotes, `raw` as written. A `~` stays: bash puts a directory there. */
export interface ShellWord {
  text: string;
  raw: string;
  /** It has an unquoted `*`, `?` or `[`: file names take its place, and one may look like an option. */
  glob: boolean;
}

/** One simple command of a chain. */
export interface ShellPart {
  words: ShellWord[];
  /** Its words as written, one space between them, without the redirections. */
  text: string;
  /** It reads what the command before it writes. */
  piped: boolean;
  /** Some of its output is thrown away. */
  redirected: boolean;
}

/** Output thrown away: the only redirections understood. What follows must end the word (`/dev/null/../x` is another file). */
const DISCARD = /(?:[12]?>[ \t]*\/dev\/null|&>[ \t]*\/dev\/null|2>&1)(?=[ \t\n;|&]|$)/y;
/** Control characters, but tab and newline: a carriage return means different things to different builds of bash. */
const CONTROL = /[\0-\x08\x0b-\x1f\x7f]/;
/** Expansions, escapes, subshells, braces, other redirections; and white space that only looks like it. */
const UNKNOWN = /[\\$`(){}<>&]|[^\S \t\n]/;
const utf8 = new TextEncoder();
/** Whether a character has the byte A0 in UTF-8: bash ends a word there in a Latin-1 locale. */
const mayEndWord = (character: string): boolean => character > "\x7f" && utf8.encode(character).includes(0xa0);

/** The simple commands of a bash command, in order; undefined when any of it is not understood. */
export function shellParts(command: string): ShellPart[] | undefined {
  if (CONTROL.test(command)) return undefined;
  const parts: ShellPart[] = [];
  let words: ShellWord[] = [];
  /** The word being read, and where it starts. */
  let word: { text: string; from: number; glob: boolean } | undefined;
  /** The operator before the command being read; a newline after `|` or `&&` goes on with the chain. */
  let before = "";
  let redirected = false;
  const endWord = (at: number) => {
    if (word) words.push({ text: word.text, raw: command.slice(word.from, at), glob: word.glob });
    word = undefined;
  };
  /** End a command at an operator; false when there is none to end. */
  const endPart = (at: number, operator: string): boolean => {
    endWord(at);
    if (!words.length) return operator === "\n";
    parts.push({ words, text: words.map((w) => w.raw).join(" "), piped: before === "|", redirected });
    words = [];
    redirected = false;
    before = operator;
    return true;
  };

  let i = 0;
  while (i < command.length) {
    const c = command[i];
    if (!word) {
      DISCARD.lastIndex = i;
      const discard = DISCARD.exec(command);
      if (discard) {
        redirected = true;
        i += discard[0].length;
        continue;
      }
      if (c === "#") return undefined; // a comment
    }
    if (c === " " || c === "\t") endWord(i);
    else if (c === "\n" || c === ";" || c === "|" || command.startsWith("&&", i)) {
      const operator = c === "&" || command.startsWith("||", i) ? c + c : c;
      if (!endPart(i, operator)) return undefined; // `;;` and the like too
      i += operator.length;
      continue;
    } else if (c === "'" || c === '"') {
      word ??= { text: "", from: i, glob: false };
      const quoted = c === "'" ? single(command, i + 1) : double(command, i + 1);
      if (!quoted) return undefined;
      word.text += quoted.text;
      i = quoted.end;
    } else if (UNKNOWN.test(c) || mayEndWord(String.fromCodePoint(command.codePointAt(i) ?? 0))) return undefined;
    else {
      word ??= { text: "", from: i, glob: false };
      word.text += c;
      if (c === "*" || c === "?" || c === "[") word.glob = true;
    }
    i++;
  }
  endPart(i, "\n");
  // `a &&` with nothing after it is not a whole command.
  return parts.length && (before === "\n" || before === ";") ? parts : undefined;
}

/** The text in single quotes from `at`, and where the closing one is. */
function single(command: string, at: number): { text: string; end: number } | undefined {
  const end = command.indexOf("'", at);
  return end < 0 ? undefined : { text: command.slice(at, end), end };
}

/** The same for double quotes; undefined too when something in them is expanded. */
function double(command: string, at: number): { text: string; end: number } | undefined {
  let text = "";
  for (let i = at; i < command.length; i++) {
    const c = command[i];
    if (c === '"') return { text, end: i };
    if (c === "$" || c === "`") return undefined;
    if (c === "\\") {
      const next = command[i + 1];
      if (next === "\n") return undefined;
      // Bash drops the backslash before these four only.
      if (next === '"' || next === "\\" || next === "$" || next === "`") i++;
    }
    text += command[i];
  }
  return undefined;
}
