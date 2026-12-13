// The question prompt (ask_user). Like the approval prompt it takes the input area's place: a row of
// headers when there are several questions, the question, its options numbered, and a last row to type
// an answer of your own. Digits pick, ↑↓ move, ←→ go between questions, space toggles where several
// may be picked, typing goes to the last row, Enter picks and moves on, Esc dismisses them all.
import { safe, type Look } from "./blocks.js";
import type { Key } from "./keys.js";
import { hints } from "./status.js";
import { stringWidth, truncate } from "./width.js";

export interface QuestionItem {
  question: string;
  header?: string;
  options?: { label: string; description?: string }[];
  multiSelect?: boolean;
}

export interface QuestionRequest {
  id: string;
  questions: QuestionItem[];
}

/** Per question the chosen labels or the typed text ([] = skipped); or the questions were dismissed. */
export type QuestionAnswer = { answers: string[][] } | { dismissed: true };

const TYPED = "Type your own answer";

export class QuestionPrompt {
  /** The question shown. */
  current = 0;
  private readonly state: { cursor: number; picked: Set<number>; typed: string; answer?: string[] }[];

  constructor(
    readonly request: QuestionRequest,
    private readonly look: Look,
  ) {
    this.state = request.questions.map(() => ({ cursor: 0, picked: new Set<number>(), typed: "" }));
  }

  private get q(): QuestionItem {
    return this.request.questions[this.current]!;
  }
  private get s() {
    return this.state[this.current]!;
  }
  private get options(): { label: string; description?: string }[] {
    return this.q.options ?? [];
  }
  /** The row index of "type your own answer". */
  private get typedRow(): number {
    return this.options.length;
  }

  /** Handle a key; returns the answers once the last question is answered, or the dismissal. */
  key(k: Key): QuestionAnswer | undefined {
    const s = this.s;
    const rows = this.typedRow + 1;
    const onTyped = s.cursor === this.typedRow;
    if (k.name === "escape") return { dismissed: true };
    if (k.name === "enter") return this.pick();
    if (k.name === "up" || (k.ctrl && k.name === "p")) s.cursor = (s.cursor + rows - 1) % rows;
    else if (k.name === "down" || (k.ctrl && k.name === "n")) s.cursor = (s.cursor + 1) % rows;
    else if (k.name === "right" || (k.name === "tab" && !k.shift)) this.move(1);
    else if (k.name === "left" || (k.name === "tab" && k.shift)) this.move(-1);
    else if (onTyped && k.name === "backspace") s.typed = [...s.typed].slice(0, -1).join("");
    else if (onTyped && k.ctrl && k.name === "u") s.typed = "";
    else if (k.name === "space" && !onTyped) {
      if (this.q.multiSelect) this.toggle(s.cursor);
    } else if (k.text && !k.ctrl && !k.alt) {
      const n = /^[1-9]$/.test(k.text) && !onTyped ? Number(k.text) - 1 : -1;
      if (n >= 0 && n < this.options.length) {
        s.cursor = n;
        if (this.q.multiSelect) this.toggle(n);
        else return this.pick();
      } else if (n === this.typedRow) s.cursor = this.typedRow;
      else {
        // Any other text starts (or continues) an answer of your own.
        s.cursor = this.typedRow;
        s.typed += k.text;
      }
    }
    return undefined;
  }

  /** Paste goes into the typed answer. */
  paste(text: string): void {
    this.s.cursor = this.typedRow;
    this.s.typed += text.replace(/\s+/g, " ");
  }

  private toggle(i: number): void {
    const p = this.s.picked;
    if (p.has(i)) p.delete(i);
    else p.add(i);
  }

  private move(d: number): void {
    const n = this.request.questions.length;
    this.current = Math.max(0, Math.min(n - 1, this.current + d));
  }

  /** Enter: answer this question, then go to the next open one, or finish when none is left. */
  private pick(): QuestionAnswer | undefined {
    const s = this.s;
    if (s.cursor === this.typedRow) s.answer = s.typed.trim() ? [s.typed.trim()] : [];
    else if (this.q.multiSelect) {
      if (!s.picked.size) s.picked.add(s.cursor);
      s.answer = [...s.picked].sort((a, b) => a - b).map((i) => this.options[i]!.label);
    } else s.answer = [this.options[s.cursor]!.label];
    // The next open question after this one, else the first open one before it.
    const open = (i: number) => !this.state[i]!.answer;
    const n = this.state.length;
    const next = [...Array(n).keys()].map((i) => (this.current + 1 + i) % n).find(open) ?? -1;
    if (next >= 0) {
      this.current = next;
      return undefined;
    }
    return { answers: this.state.map((x) => x.answer ?? []) };
  }

  /** The prompt in at most `maxRows` rows (descriptions give way first), and the cursor when typing. */
  rows(width: number, maxRows: number): { rows: string[]; cursor?: { row: number; col: number } } {
    const { theme: t, glyphs: g } = this.look;
    const s = this.s;
    const qs = this.request.questions;
    const head: string[] = [];
    if (qs.length > 1) {
      const tabs = qs.map((q, i) => {
        const label = truncate(safe(q.header ?? `Q${i + 1}`), 12, g.ellipsis);
        const done = this.state[i]!.answer ? `${g.ok} ` : "";
        return i === this.current ? t.bold(t.fg("accent", `${done}${label}`)) : t.fg("muted", `${done}${label}`);
      });
      head.push(` ${tabs.join(t.fg("muted", `  ${g.separator}  `))}`);
    } else if (this.q.header) head.push(` ${t.fg("muted", truncate(safe(this.q.header), 12, g.ellipsis))}`);
    head.push(t.bold(safe(this.q.question)));

    const multi = !!this.q.multiSelect;
    const option = (i: number, label: string) => {
      const on = i === s.cursor;
      const box = multi && i < this.typedRow ? `${s.picked.has(i) ? "[x]" : "[ ]"} ` : "";
      const text = `${i + 1}. ${box}${label}`;
      return on ? `${t.bold(t.fg("accent", g.prompt))} ${t.fg("accent", text)}` : `  ${text}`;
    };
    const full: string[] = [];
    const short: string[] = [];
    this.options.forEach((o, i) => {
      const row = option(i, safe(o.label));
      full.push(row);
      short.push(row);
      if (o.description) full.push(t.fg("muted", `     ${safe(o.description)}`));
    });
    const typedRow = option(this.typedRow, s.typed || s.cursor === this.typedRow ? `${s.typed}` : t.fg("muted", TYPED));
    full.push(typedRow);
    short.push(typedRow);

    const keys: [string, string][] = [[`1-${this.options.length}`, multi ? "toggle" : "pick"]];
    if (multi) keys.push(["enter", "done"]);
    keys.push(["↑↓", "move"]);
    if (qs.length > 1) keys.push(["←→", "question"]);
    keys.push(["esc", "dismiss"]);
    const fixed = 1 + head.length + 3;
    const body = fixed + full.length <= maxRows ? full : short;
    const rows = [t.fg("rule", g.horizontal.repeat(width)), ...head, ...body, "", "  " + hints(keys, this.look)].map((r) =>
      truncate(r, width, g.ellipsis),
    );
    if (s.cursor !== this.typedRow) return { rows };
    const row = 1 + head.length + body.indexOf(typedRow);
    return { rows, cursor: { row, col: Math.min(width, stringWidth(rows[row]!)) } };
  }
}
