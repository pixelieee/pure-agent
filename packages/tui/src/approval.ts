// The approval prompt. It takes the place of the input area while a write or a command waits: a bold
// question, the command or the diff, then `❯ 1. Yes` / `2. Yes, always …` / `3. No, tell pure why`,
// answered with y, a, n, the digits, or ↑↓ and Enter. "No" opens a one-line field for the reason. A call a hook
// sends through approval (a protected path, say) is asked every time: it shows the reason and has no "always".
import { editHunks, safe, type Look } from "./blocks.js";
import { diffView, type DiffRow } from "./diff.js";
import { commandRules, rulesText } from "./command-rules.js";
import { highlight } from "./highlight.js";
import type { Key } from "./keys.js";
import { wrap } from "./layout.js";
import { hints } from "./status.js";
import { stringWidth, truncate } from "./width.js";

export interface ApprovalRequest {
  id: string;
  name: string;
  input: unknown;
  permission: string;
  /** Why a hook asks; such a call is asked every time, so there is no "always". */
  reason?: string;
}

type Choice = "yes" | "always" | "no";

export interface ApprovalAnswer {
  allow: boolean;
  /** Allow this kind of call for the rest of the session (see `alwaysLabel`). */
  always?: boolean;
  reason?: string;
}

/** The rule that "always" makes for a call; `text` is what it covers. */
export type Always =
  /** Shell commands made of these: `git diff, echo, node --version` (see command-rules.ts). */
  | { kind: "commands"; text: string }
  /** The shell command `text`, only as written. */
  | { kind: "exact"; text: string }
  /** Every edit and write: `text` is the mode that allows them. */
  | { kind: "edits"; text: "accept-edits" }
  /** Every call of the tool `text`. */
  | { kind: "tool"; text: string };

/**
 * What "always" covers for a call that asks; undefined when only a one-time yes is possible, as a hook asks. `bash`:
 * shell commands run in bash (see commandRules).
 */
export function alwaysOf({ name, input, permission, reason }: Omit<ApprovalRequest, "id">, bash: boolean): Always | undefined {
  if (reason) return undefined;
  if (name === "shell") {
    const command = field(input, "command");
    const rules = commandRules(command, bash);
    const text = rulesText(rules);
    return { kind: rules.length === 1 && rules[0].kind !== "prefix" && text === command.trim() ? "exact" : "commands", text };
  }
  return permission === "write" ? { kind: "edits", text: "accept-edits" } : { kind: "tool", text: name };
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
    /**
     * File-numbered hunks of an edit or write (see editHunks), the shell's language for colouring a command, whether
     * commands run in bash (see alwaysOf), and who asks, when it is not the main agent.
     */
    private readonly opts: { hunks?: DiffRow[][]; shell?: string; bash?: boolean; from?: string } = {},
  ) {}

  /** What option 2 allows: `'git diff, echo' this session`, or all edits. */
  get alwaysLabel(): string {
    const always = alwaysOf(this.request, this.opts.bash === true);
    switch (always?.kind) {
      case "commands":
        return `Yes, always for '${safe(always.text).replace(/\s+/g, " ")}' this session`;
      case "exact":
        return "Yes, always for this exact command this session";
      case "edits":
        return "Yes, allow all edits this session";
      case "tool":
        return `Yes, always for ${safe(always.text)} this session`;
    }
    return ""; // only a one-time yes: the option is not shown
  }

  /** The options, in order: no "always" when a hook asks. */
  private get choices(): Choice[] {
    return this.request.reason ? ["yes", "no"] : ["yes", "always", "no"];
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
    const choices = this.choices;
    const n = choices.length;
    const pick = (c: Choice | undefined): ApprovalAnswer | undefined => {
      if (c === "yes") return { allow: true };
      if (c === "always") return { allow: true, always: true };
      if (c === "no") {
        this.selected = n - 1;
        this.reason = "";
      }
      return undefined;
    };
    if (k.name === "escape") return { allow: false };
    if (k.name === "up" || (k.ctrl && k.name === "p")) this.selected = (this.selected + n - 1) % n;
    else if (k.name === "down" || (k.ctrl && k.name === "n") || (k.name === "tab" && !k.shift)) this.selected = (this.selected + 1) % n;
    else if (k.name === "enter") return pick(choices[this.selected]);
    else if (k.text) {
      const t = k.text.toLowerCase();
      if (/^[1-9]$/.test(t)) return pick(choices[Number(t) - 1]);
      const named = ({ y: "yes", a: "always", n: "no" } as Record<string, Choice | undefined>)[t];
      if (named && choices.includes(named)) return pick(named);
    }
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

    const labels: Record<Choice, string> = { yes: "Yes", always: this.alwaysLabel, no: "No, tell pure why" };
    const why = this.request.reason ? [t.fg("warning", safe(this.request.reason))] : [];
    // What is left for the "always" label beside the other rows: two rules, the question, a row of preview, two empty
    // rows, two options and the hint.
    const labelRoom = Math.max(1, maxRows - 8 - why.length);
    const options = this.choices.flatMap((c, i) => {
      const label = labels[c];
      const on = i === this.selected;
      const text = c === "no" && this.reason !== null ? `${label}: ${this.reason}` : label;
      // Every rule shows, or that some do not: one cut off at the edge would be allowed unseen.
      let lines = c === "always" ? wrap(text, Math.max(1, width - 5)) : [text];
      if (lines.length > labelRoom) lines = [...lines.slice(0, labelRoom - 1), `${g.ellipsis} ${lines.length - labelRoom + 1} more lines`];
      const [head, ...more] = lines;
      const paint = (line: string) => (on ? t.fg("accent", line) : line);
      return [`${on ? t.bold(t.fg("accent", g.prompt)) : " "} ${paint(`${i + 1}. ${head}`)}`, ...more.map((line) => `     ${paint(line)}`)];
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
            [["y", "yes"], ...(this.request.reason ? [] : [["a", "always"] as [string, string]]), ["n", "no"], ["↑↓", "move"], ["esc", "deny"]],
            this.look,
          );

    const who = this.opts.from ? t.fg("muted", ` ${g.separator} ${safe(this.opts.from)}`) : "";
    const room = Math.max(1, maxRows - options.length - 5 - why.length);
    if (preview.length > room) preview = [...preview.slice(0, room - 1), t.fg("muted", `  ${g.ellipsis} ${preview.length - room + 1} more lines`)];
    const rows = [t.fg("rule", g.horizontal.repeat(width)), t.bold(question) + who, ...why, ...preview, "", ...options, "", "  " + hint].map((r) =>
      truncate(r, width, g.ellipsis),
    );
    if (this.reason === null) return { rows };
    const row = rows.length - 3;
    return { rows, cursor: { row, col: Math.min(width, stringWidth(rows[row])) } };
  }
}
