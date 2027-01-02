// The approval prompt. It takes the place of the input area while a write or a command waits: a bold
// question, the command or the diff, then `❯ 1. Yes` / `2. Yes, always …` / `3. No, tell pure why`,
// answered with y, a, n, the digits, or ↑↓ and Enter. "No" opens a one-line field for the reason. A call that comes
// with a reason (a hook's, for a protected path say, or plan mode's) is asked every time: it shows it and has no "always".
import { normalize, sep } from "node:path";
import { editHunks, safe, type Look } from "./blocks.js";
import { diffView, type DiffRow } from "./diff.js";
import { commandRules, rulesText } from "./command-rules.js";
import { highlight } from "./highlight.js";
import type { Key } from "./keys.js";
import { wrap } from "./layout.js";
import { hints } from "./status.js";
import { stringWidth, tokens, truncate } from "./width.js";

export interface ApprovalRequest {
  id: string;
  name: string;
  input: unknown;
  permission: string;
  /** Why it asks though a rule may cover it: a hook's reason, or plan mode's. Such a call is asked every time, so there is no "always". */
  reason?: string;
}

type Choice = "yes" | "always" | "no";

/** How a shell command runs when nothing waits for it: a service outlives the task. */
function howItRuns(input: unknown): string {
  const { service, background } = (input ?? {}) as { service?: unknown; background?: unknown };
  if (service === true) return ", which goes on after the task";
  return background === true ? " in the background" : "";
}

export interface ApprovalAnswer {
  allow: boolean;
  /** Allow this kind of call for the rest of the session (see `alwaysLabel`). */
  always?: boolean;
  reason?: string;
}

/** The rule that "always" makes for a call; `text` is what it covers. */
export type Always =
  /** Shell commands made of these: `git diff …, echo …, node --version` (see command-rules.ts). */
  | { kind: "commands"; text: string }
  /** The shell command `text`, only as written. */
  | { kind: "exact"; text: string }
  /** Every edit and write: `text` is the mode that allows them. */
  | { kind: "edits"; text: "accept-edits" }
  /** Every call of the tool `text`. */
  | { kind: "tool"; text: string };

/**
 * What "always" covers for a call that asks; undefined when only a one-time yes is possible, as it comes with a reason. `bash`:
 * shell commands run in bash (see commandRules). `more`: see rulesText.
 */
export function alwaysOf({ name, input, permission, reason }: Omit<ApprovalRequest, "id">, bash: boolean, more?: string): Always | undefined {
  if (reason) return undefined;
  if (name === "shell") {
    const command = field(input, "command");
    const rules = commandRules(command, bash);
    const text = rulesText(rules, more);
    return { kind: rules.length === 1 && rules[0].kind !== "prefix" && text === command.trim() ? "exact" : "commands", text };
  }
  return permission === "write" ? { kind: "edits", text: "accept-edits" } : { kind: "tool", text: name };
}

const field = (input: unknown, k: string) => {
  const v = (input as Record<string, unknown> | null)?.[k];
  return typeof v === "string" ? v : "";
};

/**
 * Characters that `safe` leaves and that show nothing, or a blank that a shell does not take for a space. An emoji's own
 * selector (U+FE0F) stays with it, and so does the wide space of Chinese and Japanese text.
 */
const BLANK = /(?<!\p{Emoji})\ufe0f|(?![\ufe0f \u3000])[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Zs}\u2800]/gu;

/** Text that the user decides about, with every character in sight: what shows nothing by itself is an escape. */
export const exact = (s: string): string =>
  safe(s).replace(BLANK, (ch) => {
    const code = ch.codePointAt(0)!.toString(16).padStart(4, "0");
    return code.length > 4 ? `\\u{${code}}` : `\\u${code}`;
  });

/** The same on one line. */
const inline = (s: string): string => exact(s).replaceAll("\n", "^J");

/** The file that a path names: one with `.` or `..` inside is shown as what it comes to. */
function namedFile(path: string): string {
  if (!/(^|[\\/])\.\.?([\\/]|$)/.test(path)) return path;
  const file = normalize(path);
  return path.includes("/") ? file.replaceAll(sep, "/") : file;
}

/** At most `max` cells of a string: its start and its end, with an ellipsis between them. */
function middle(s: string, max: number, ellipsis: string): string {
  if (!s || stringWidth(s, true) <= max) return s;
  const parts = tokens(s, true);
  const side = Math.max(1, Math.floor((max - stringWidth(ellipsis)) / 2));
  const take = (from: typeof parts) => {
    let w = 0;
    const n = from.findIndex((p) => (w += p.width) > side);
    return n < 0 ? from : from.slice(0, n);
  };
  const text = (from: typeof parts) => from.map((p) => p.text).join("");
  return text(take(parts)) + ellipsis + text(take([...parts].reverse()).reverse());
}

export class ApprovalPrompt {
  selected = 0;
  /** The reason being typed after choosing "No". */
  reason: string | null = null;
  /** The whole preview as drawn last, for its width: a long one takes a while, and keys draw the prompt again. */
  private drawn: { width: number; rows: string[] } | undefined;

  constructor(
    readonly request: ApprovalRequest,
    private readonly look: Look,
    /**
     * File-numbered hunks of an edit or write (see editHunks), the shell's language for colouring a command, whether
     * commands run in bash (see alwaysOf), and who asks, when it is not the main agent.
     */
    private readonly opts: { hunks?: DiffRow[][]; shell?: string; bash?: boolean; from?: string } = {},
  ) {}

  /** What option 2 allows: `'git diff …, echo …' this session`, or all edits. */
  get alwaysLabel(): string {
    const always = alwaysOf(this.request, this.opts.bash === true, this.look.glyphs.ellipsis);
    switch (always?.kind) {
      case "commands":
        return `Yes, always for '${inline(always.text)}' this session`;
      case "exact":
        return "Yes, always for this exact command this session";
      case "edits":
        return "Yes, allow all edits this session";
      case "tool":
        return `Yes, always for ${inline(always.text)} this session`;
    }
    return ""; // only a one-time yes: the option is not shown
  }

  /** The options, in order: no "always" for a call that comes with a reason. */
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

  /** A line in rows of at most `width` cells: `lead` before the first, and a mark on each that goes on from the one above. */
  private wrapped(line: string, lead: string, width: number): string[] {
    const goesOn = this.look.theme.fg("muted", `  ${this.look.glyphs.followUp}`.padEnd(4));
    return wrap(line, Math.max(1, width - 4), true).map((r, i) => (i ? goesOn : lead) + r);
  }

  /** The command, the change or the input: all of it, in rows of at most `width` cells. A mark leads a row that goes on from the one above. */
  private preview(width: number): string[] {
    if (this.drawn?.width === width) return this.drawn.rows;
    const { theme: t } = this.look;
    const { name, input } = this.request;
    const wrapped = (line: string, lead: string) => this.wrapped(line, lead, width);
    let rows: string[];
    if (name === "shell") {
      const lines = highlight(exact(field(input, "command")).split("\n"), this.opts.shell, t, { plainComments: true });
      rows = lines.flatMap((l, i) => wrapped(l, i ? "    " : t.fg("muted", "  $ ")));
    } else if (name === "edit" || name === "write") {
      const hunks = (this.opts.hunks ?? editHunks(name, input)).map((h) => h.map((r) => ({ ...r, text: exact(r.text) })));
      const lang = /\.(\w+)$/.exec(field(input, "path"))?.[1];
      rows = diffView(hunks, Math.max(1, width - 2), this.look, { lang, whole: true }).map((r) => "  " + r);
    } else rows = wrapped(exact(JSON.stringify(input)), "    ").map((r) => t.fg("muted", r));
    this.drawn = { width, rows };
    return rows;
  }

  /**
   * The prompt, and the cursor when typing a reason. It takes at most `maxRows` rows where the question, the options and the
   * hints leave room for some of the preview. The preview gives way first: of a diff the start stays, of anything else the
   * start and the end. A path or a hook's reason that would take too many rows loses its middle.
   */
  rows(width: number, maxRows: number): { rows: string[]; cursor?: { row: number; col: number } } {
    const { theme: t, glyphs: g } = this.look;
    const { name, input } = this.request;
    const edits = name === "edit" || name === "write";
    let preview = this.preview(width);

    const labels: Record<Choice, string> = { yes: "Yes", always: this.alwaysLabel, no: "No, tell pure why" };
    // The question and a hook's reason wrap, over a third and a quarter of the rows beside the options.
    const beside = maxRows - this.choices.length - 1;
    const cells = (share: number) => Math.max(1, Math.floor(beside / share)) * Math.max(1, width - 5);
    const from = this.opts.from ? ` ${g.separator} ${inline(this.opts.from)}` : "";
    const [verb, target] =
      name === "shell"
        ? [`Run this command${howItRuns(input)}`, ""]
        : edits
          ? [name === "edit" ? "Edit " : "Write ", inline(namedFile(field(input, "path")))]
          : ["Allow ", inline(name)];
    const asked = middle(target, cells(3) - stringWidth(`${verb}?${from}`, true), g.ellipsis);
    const question = this.wrapped(t.bold(`${verb}${asked}?`) + (from && t.fg("muted", from)), "", width);
    const reason = exact(this.request.reason ?? "").replace(/\s*\n\s*/g, " ");
    const why = reason ? this.wrapped(t.fg("warning", middle(reason, cells(4), g.ellipsis)), "", width) : [];
    // The "always" label wraps too, while three rows of the preview stay.
    const labelRoom = Math.max(1, beside + 1 - question.length - why.length - Math.min(3, preview.length));
    const options = this.choices.flatMap((c, i) => {
      const label = labels[c];
      const on = i === this.selected;
      const text = c === "no" && this.reason !== null ? `${label}: ${this.reason}` : label;
      // Every rule shows, or that some do not: one cut off at the edge would be allowed unseen.
      let lines = c === "always" ? wrap(text, Math.max(1, width - 5), true) : [text];
      if (labelRoom === 1) lines = [text];
      else if (lines.length > labelRoom) lines = [...lines.slice(0, labelRoom - 1), `${g.ellipsis} ${lines.length - labelRoom + 1} more lines`];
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

    // On a very low screen the rule and the blank rows make place for the preview.
    const left = maxRows - options.length - 1 - question.length - why.length;
    const tight = left - 3 < Math.min(3, preview.length);
    const room = Math.max(edits ? 1 : 2, tight ? left : left - 3);
    if (preview.length > room) {
      const hidden = preview.length - room + 1;
      const end = edits ? 0 : Math.ceil((room - 1) / 2);
      const note = edits ? t.fg("muted", `  ${g.ellipsis} ${hidden} more lines`) : t.fg("warning", `  ${g.ellipsis} ${hidden} lines hidden`);
      preview = [...preview.slice(0, room - 1 - end), note, ...preview.slice(preview.length - end)];
    }
    const blank = tight ? [] : [""];
    const rule = tight ? [] : [t.fg("rule", g.horizontal.repeat(width))];
    const rows = [...rule, ...question, ...why, ...preview, ...blank, ...options, ...blank, "  " + hint].map((r) =>
      truncate(r, width, g.ellipsis, true),
    );
    if (this.reason === null) return { rows };
    const row = rows.length - 2 - blank.length;
    return { rows, cursor: { row, col: Math.min(width, stringWidth(rows[row])) } };
  }
}
