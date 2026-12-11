// The approval prompt. It takes the place of the input area while a write or a command waits: a bold
// question, the command or the diff, then `❯ 1. Yes` / `2. Yes, always …` / `3. No, tell pure why`,
// answered with y, a, n, the digits, or ↑↓ and Enter. "No" opens a one-line field for the reason.
import { editHunks, safe, type Look } from "./blocks.js";
import { diffView, type DiffRow } from "./diff.js";
import { highlight } from "./highlight.js";
import type { Key } from "./keys.js";
import { hints } from "./status.js";
import { stringWidth, truncate } from "./width.js";

export interface ApprovalRequest {
  id: string;
  name: string;
  input: unknown;
  permission: string;
}

export interface ApprovalAnswer {
  allow: boolean;
  /** Allow this kind of call for the rest of the session (see `alwaysLabel`). */
  always?: boolean;
  reason?: string;
}

/** Characters that chain or redirect shell commands; a command with any of them is only ever allowed exactly. */
const CHAINING = /[;&|`$<>(){}\n\r]/;
/** Programs whose first argument is a script: allowing a prefix of these would allow anything. */
const INTERPRETERS = /^(bash|sh|zsh|fish|pwsh|powershell|cmd|python3?|node|deno|bun|ruby|perl|php|npx|bunx|env|sudo|xargs|eval|exec)(\.exe)?$/i;

/**
 * The part of a shell command a session rule allows: `git diff --stat` → `git diff`, `ls -la` → `ls`.
 * A command that chains, redirects or runs an interpreter is allowed only exactly as written.
 */
export function commandPrefix(command: string): { prefix: string; exact: boolean } {
  const c = command.trim();
  const words = c.split(/\s+/);
  if (CHAINING.test(c) || INTERPRETERS.test(words[0])) return { prefix: c, exact: true };
  const two = words.length > 1 && /^[a-z][\w-]*$/i.test(words[1]);
  return { prefix: words.slice(0, two ? 2 : 1).join(" "), exact: false };
}

/** Whether a session rule from `commandPrefix` allows a command. */
export function ruleAllows(rule: { prefix: string; exact: boolean }, command: string): boolean {
  const c = command.trim();
  if (rule.exact || CHAINING.test(c)) return c === rule.prefix;
  return c === rule.prefix || c.startsWith(rule.prefix + " ");
}

const field = (input: unknown, k: string) => {
  const v = (input as Record<string, unknown> | null)?.[k];
  return typeof v === "string" ? v : "";
};

export class ApprovalPrompt {
  selected = 0;
  /** The reason being typed after choosing "No". */
  reason: string | null = null;

  constructor(
    readonly request: ApprovalRequest,
    private readonly look: Look,
    /** File-numbered hunks of an edit or write (see editHunks), and the shell's language for colouring a command. */
    private readonly opts: { hunks?: DiffRow[][]; shell?: string } = {},
  ) {}

  /** What option 2 allows: `'git diff' this session`, or all edits. */
  get alwaysLabel(): string {
    const { name, input } = this.request;
    if (name === "shell") {
      const r = commandPrefix(field(input, "command"));
      return r.exact ? "Yes, always for this exact command this session" : `Yes, always for '${safe(r.prefix)}' this session`;
    }
    if (this.request.permission === "write") return "Yes, allow all edits this session";
    return `Yes, always for ${safe(name)} this session`;
  }

  /** Handle a key; returns the answer once the user has decided. */
  key(k: Key): ApprovalAnswer | undefined {
    if (this.reason !== null) {
      if (k.name === "enter") return { allow: false, ...(this.reason.trim() ? { reason: this.reason.trim() } : {}) };
      if (k.name === "escape") return { allow: false };
      if (k.name === "backspace") this.reason = [...this.reason].slice(0, -1).join("");
      else if (k.ctrl && k.name === "u") this.reason = "";
      else if (k.text) this.reason += k.text;
      return undefined;
    }
    const pick = (i: number): ApprovalAnswer | undefined => {
      if (i === 0) return { allow: true };
      if (i === 1) return { allow: true, always: true };
      this.selected = 2;
      this.reason = "";
      return undefined;
    };
    if (k.name === "escape") return { allow: false };
    if (k.name === "up" || (k.ctrl && k.name === "p")) this.selected = (this.selected + 2) % 3;
    else if (k.name === "down" || (k.ctrl && k.name === "n") || (k.name === "tab" && !k.shift)) this.selected = (this.selected + 1) % 3;
    else if (k.name === "enter") return pick(this.selected);
    else if (k.text && /^[1-3yan]$/i.test(k.text)) return pick({ "1": 0, y: 0, "2": 1, a: 1, "3": 2, n: 2 }[k.text.toLowerCase()]!);
    return undefined;
  }

  /** Paste goes into the reason field. */
  paste(text: string): void {
    if (this.reason !== null) this.reason += text.replace(/\s+/g, " ");
  }

  /** The prompt in at most `maxRows` rows (the preview gives way first), and the cursor when typing a reason. */
  rows(width: number, maxRows: number): { rows: string[]; cursor?: { row: number; col: number } } {
    const { theme: t, glyphs: g } = this.look;
    const { name, input } = this.request;
    const path = safe(field(input, "path"));
    const question =
      name === "shell" ? "Run this command?" : name === "edit" ? `Edit ${path}?` : name === "write" ? `Write ${path}?` : `Allow ${safe(name)}?`;
    let preview: string[];
    if (name === "shell") {
      const cmd = safe(field(input, "command")).split("\n");
      preview = highlight(cmd, this.opts.shell, t).map((l, i) => t.fg("muted", i ? "    " : "  $ ") + l);
    } else if (name === "edit" || name === "write") {
      const hunks = this.opts.hunks ?? editHunks(name, input);
      preview = diffView(hunks, Math.max(1, width - 2), this.look, { lang: /\.(\w+)$/.exec(path)?.[1] }).map((r) => "  " + r);
    } else preview = [t.fg("muted", "  " + safe(JSON.stringify(input)))];

    const options = ["Yes", this.alwaysLabel, "No, tell pure why"].map((label, i) => {
      const on = i === this.selected;
      const text = i === 2 && this.reason !== null ? `${label}: ${this.reason}` : label;
      return on ? `${t.bold(t.fg("accent", g.prompt))} ${t.fg("accent", `${i + 1}. ${text}`)}` : `  ${i + 1}. ${text}`;
    });
    const hint =
      this.reason !== null
        ? hints(
            [
              ["enter", "send"],
              ["esc", "deny without a reason"],
            ],
            this.look,
          )
        : hints(
            [
              ["y", "yes"],
              ["a", "always"],
              ["n", "no"],
              ["↑↓", "move"],
              ["esc", "deny"],
            ],
            this.look,
          );

    const room = Math.max(1, maxRows - options.length - 5);
    if (preview.length > room) preview = [...preview.slice(0, room - 1), t.fg("muted", `  ${g.ellipsis} ${preview.length - room + 1} more lines`)];
    const rows = [t.fg("rule", g.horizontal.repeat(width)), t.bold(question), ...preview, "", ...options, "", "  " + hint].map((r) =>
      truncate(r, width, g.ellipsis),
    );
    if (this.reason === null) return { rows };
    const row = rows.length - 3;
    return { rows, cursor: { row, col: Math.min(width, stringWidth(rows[row])) } };
  }
}
