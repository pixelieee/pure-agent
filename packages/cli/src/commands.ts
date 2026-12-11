// Slash commands of the interactive session: the list, matching, Tab completion and parsing.
// No I/O here, so it can be tested on its own.

export interface Command {
  name: string;
  args?: string;
  description: string;
}

export const COMMANDS: readonly Command[] = [
  { name: "help", description: "list commands and how to send text that starts with /" },
  { name: "model", args: "[id]", description: "list the models, or switch: <id> or <provider>/<id>" },
  { name: "effort", args: "[level]", description: "show the effort, or set it: low, medium, high, xhigh, max" },
  { name: "thinking", args: "[show|hide]", description: "show the model's thinking while it happens, or hide it" },
  { name: "tools", description: "list the tools the agent can use" },
  { name: "status", description: "session settings, endpoint and whether credentials are set" },
  { name: "resume", args: "[n|id]", description: "list this directory's saved sessions, or continue one" },
  { name: "reset", description: "clear the conversation" },
  { name: "clear", description: "clear the conversation (same as /reset)" },
  { name: "exit", description: "quit" },
  { name: "quit", description: "quit" },
];

/** The command name being typed, if the line is "/" followed by letters only; otherwise null. */
export function typedName(line: string): string | null {
  const m = /^\/([a-z]*)$/i.exec(line);
  return m ? m[1].toLowerCase() : null;
}

/** Commands whose name starts with `prefix` (without the slash). */
export const matchCommands = (prefix: string): Command[] => COMMANDS.filter((c) => c.name.startsWith(prefix.toLowerCase()));

/**
 * readline completer. A unique match completes in full (plus a space if it takes an argument); several
 * matches complete their common prefix. With `quiet`, several matches are returned as that prefix
 * alone, so a second Tab doesn't print a list over the live menu.
 */
export function complete(line: string, quiet = false): [string[], string] {
  const name = typedName(line);
  if (name === null) return [[], line];
  const hits = matchCommands(name);
  if (hits.length === 1) return [[`/${hits[0].name}${hits[0].args ? " " : ""}`], line];
  const all = hits.map((c) => `/${c.name}`);
  return [quiet && all.length ? [commonPrefix(all)] : all, line];
}

export function commonPrefix(words: string[]): string {
  if (!words.length) return "";
  let p = words[0];
  for (const w of words) while (!w.startsWith(p)) p = p.slice(0, -1);
  return p;
}

export type Parsed =
  | { kind: "prompt"; text: string }
  | { kind: "command"; name: string; arg: string }
  | { kind: "unknown"; word: string; suggestion?: string };

/**
 * What a submitted line means. A line is a command when it starts with "/" and a word. "//" escapes:
 * "//text" sends "/text". Text starting with "/ ", or whose first word is a path (it has another "/"),
 * goes to the model as typed.
 */
export function parseLine(line: string): Parsed {
  const text = line.trim();
  if (text.startsWith("//")) return { kind: "prompt", text: text.slice(1) };
  if (!text.startsWith("/") || /^\/\s/.test(text)) return { kind: "prompt", text };
  const [word] = text.split(/\s/, 1);
  if (word.slice(1).includes("/")) return { kind: "prompt", text };
  const name = word.slice(1).toLowerCase();
  const arg = text.slice(word.length).trim();
  if (COMMANDS.some((c) => c.name === name)) return { kind: "command", name, arg };
  return { kind: "unknown", word, suggestion: closest(name) };
}

/** The command closest to `name`: a prefix match, or one at most 2 edits away. */
export function closest(name: string): string | undefined {
  const prefixed = matchCommands(name);
  if (name && prefixed.length) return prefixed[0].name;
  let best: { name: string; d: number } | undefined;
  for (const c of COMMANDS) {
    const d = distance(name, c.name);
    if (d <= 2 && (!best || d < best.d)) best = { name: c.name, d };
  }
  return best?.name;
}

/** Levenshtein distance. */
function distance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) row[j] = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = row;
  }
  return prev[b.length];
}

/** The command list, one per line, for /help and --help. */
export const commandHelp = (indent = "  "): string =>
  COMMANDS.map((c) => `${indent}${`/${c.name}${c.args ? " " + c.args : ""}`.padEnd(18)} ${c.description}`).join("\n");
