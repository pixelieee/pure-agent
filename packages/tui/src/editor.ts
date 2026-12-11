// The input box: a multi-line editor between two full-width rules. Lines wrap at word boundaries in
// cells (CJK takes two), continuation rows are indented 2, and the box grows to `maxRows` before it
// scrolls. Large pastes become one-unit chips (`[pasted 120 lines]`) that expand on submit; `!` on an
// empty box switches to shell mode. Keys follow readline and the TUI spec §2.4.
import type { Glyphs } from "./glyphs.js";
import { History } from "./history.js";
import { keyId, type InputEvent } from "./keys.js";
import type { Theme } from "./theme.js";
import { ANSI, closesLine, graphemes, stringWidth, truncate } from "./width.js";

export type InputMode = "prompt" | "shell";
/** What a key did: submitted the input, was used, or was left for the caller (null). */
export type EditorResult = { kind: "submit"; text: string; display: string; mode: InputMode } | { kind: "handled" } | null;

export interface EditorOptions {
  theme: Theme;
  glyphs: Glyphs;
  history?: History;
  /** Muted text shown in the empty box, e.g. what the permission mode does. */
  placeholder?: string;
  /** Rows of text before the box scrolls. */
  maxRows?: number;
  /** A paste with more lines than this, or more characters than `pasteChars`, becomes a chip. */
  pasteLines?: number;
  pasteChars?: number;
  now?: () => number;
}

interface Row {
  start: number;
  end: number;
  /** First row of a logical line (not a wrapped continuation). */
  first: boolean;
}

/** How long a first Esc waits for a second one that clears the box (ms). */
const ESC_TWICE = 800;
const isWord = (g: string) => /[\p{L}\p{N}_]/u.test(g);
const UNSAFE = /[\x00-\x08\x0b-\x1f\x7f-\x9f‪-‮⁦-⁩]/g;

export class Editor {
  text = "";
  /** UTF-16 offset of the cursor, always on a grapheme boundary and never inside a chip. */
  cursor = 0;
  mode: InputMode = "prompt";
  placeholder: string;
  /** A task runs: the rules dim and the prompt takes the spinner's colour (not bold), so the box steps back. */
  busy = false;
  readonly history: History;
  private readonly opts: Required<Omit<EditorOptions, "history" | "placeholder">>;
  private readonly pastes = new Map<string, string>();
  private killed = "";
  private goal: number | null = null;
  private lastEsc = -Infinity;
  private top = 0;
  private width = 80;
  private stopsFor: { text: string; stops: number[]; chips: [number, number][] } = { text: "", stops: [0], chips: [] };

  constructor(opts: EditorOptions) {
    this.history = opts.history ?? new History();
    this.placeholder = opts.placeholder ?? "";
    // Descriptors, not a spread: a `theme` getter keeps following the app's theme.
    this.opts = Object.defineProperties(
      { maxRows: 10, pasteLines: 10, pasteChars: 1000, now: Date.now },
      Object.getOwnPropertyDescriptors(opts),
    ) as typeof this.opts;
  }

  /** True between a first Esc on a non-empty box and the moment a second one would clear it. */
  get escArmed(): boolean {
    return !this.empty && this.opts.now() - this.lastEsc < ESC_TWICE;
  }

  get empty(): boolean {
    return this.text === "" && this.mode === "prompt";
  }

  /** Replace the contents; a leading `!` selects shell mode. The cursor goes to the end. */
  setText(s: string): void {
    this.mode = s.startsWith("!") ? "shell" : "prompt";
    this.text = this.mode === "shell" ? s.slice(1) : s;
    this.cursor = this.text.length;
    this.goal = null;
  }

  clear(): void {
    this.setText("");
    this.top = 0;
  }

  /** Insert text at the cursor, as typed (no chip). */
  insert(s: string): void {
    this.text = this.text.slice(0, this.cursor) + s + this.text.slice(this.cursor);
    this.cursor += s.length;
    this.goal = null;
  }

  /** Replace `text[start, end)` with `s` and put the cursor after it (completions). */
  replace(start: number, end: number, s: string): void {
    this.text = this.text.slice(0, start) + s + this.text.slice(end);
    this.cursor = start + s.length;
    this.goal = null;
  }

  handle(e: InputEvent): EditorResult {
    if (e.kind === "reply") return null;
    if (e.kind === "paste") return (this.paste(e.text), { kind: "handled" });
    const id = keyId(e);
    if (id !== "escape") this.lastEsc = -Infinity;
    if (id === "escape") {
      if (this.empty) return null;
      if (!this.escArmed) return ((this.lastEsc = this.opts.now()), null);
      this.history.push(this.serialized());
      this.clear();
      return { kind: "handled" };
    }
    if (e.text !== undefined) {
      if (e.text === "!" && this.empty) this.mode = "shell";
      else this.insert(e.text.replace(UNSAFE, ""));
      return { kind: "handled" };
    }
    const lineStart = this.text.lastIndexOf("\n", this.cursor - 1) + 1;
    let lineEnd = this.text.indexOf("\n", this.cursor);
    if (lineEnd < 0) lineEnd = this.text.length;
    switch (id) {
      case "enter":
        if (this.text[this.cursor - 1] === "\\") return (this.cut(this.cursor - 1, this.cursor), this.insert("\n"), { kind: "handled" });
        return this.submit();
      case "shift+enter": // one newline key (and \ then Enter); Ctrl+Enter and Alt+Enter are the caller's
        this.insert("\n");
        break;
      case "backspace":
      case "ctrl+h":
        if (this.cursor === 0 && this.text === "" && this.mode === "shell") this.mode = "prompt";
        else this.cut(this.prev(this.cursor), this.cursor);
        break;
      case "delete":
      case "ctrl+d":
        if (this.empty && id === "ctrl+d") return null;
        this.cut(this.cursor, this.next(this.cursor));
        break;
      case "left":
      case "ctrl+b":
        this.move(this.prev(this.cursor));
        break;
      case "right":
      case "ctrl+f":
        this.move(this.next(this.cursor));
        break;
      case "alt+b":
      case "ctrl+left":
        this.move(this.wordLeft(this.cursor));
        break;
      case "alt+f":
      case "ctrl+right":
        this.move(this.wordRight(this.cursor));
        break;
      case "home":
      case "ctrl+a":
        this.move(lineStart);
        break;
      case "end":
      case "ctrl+e":
        this.move(lineEnd);
        break;
      case "ctrl+home":
        this.move(0);
        break;
      case "ctrl+end":
        this.move(this.text.length);
        break;
      case "ctrl+k":
        this.kill(this.cursor, lineEnd === this.cursor ? Math.min(lineEnd + 1, this.text.length) : lineEnd);
        break;
      case "ctrl+u":
        this.kill(lineStart === this.cursor ? Math.max(0, lineStart - 1) : lineStart, this.cursor);
        break;
      case "ctrl+w":
      case "alt+backspace":
      case "ctrl+backspace":
        this.kill(this.wordLeft(this.cursor), this.cursor);
        break;
      case "alt+d":
        this.kill(this.cursor, this.wordRight(this.cursor));
        break;
      case "ctrl+y":
        this.insert(this.killed);
        break;
      case "up":
      case "ctrl+p":
        return this.vertical(-1);
      case "down":
      case "ctrl+n":
        return this.vertical(1);
      default:
        return null;
    }
    return { kind: "handled" };
  }

  /**
   * The box as screen lines for a region `width` cells wide (pass the terminal width minus one),
   * and where the cursor goes, relative to the first line.
   */
  render(width: number): { lines: string[]; cursor: { row: number; col: number } } {
    this.width = width;
    const { theme: t, glyphs: g } = this.opts;
    const shell = this.mode === "shell";
    const dimmed = this.busy && !shell;
    const paintRule = (n: number) => {
      const r = t.fg(shell ? "warning" : "rule", g.horizontal.repeat(Math.max(0, n)));
      return dimmed ? t.dim(r) : r;
    };
    const rule = paintRule(width);
    const prompt = (dimmed ? t.fg("accent", g.prompt) : t.bold(t.fg(shell ? "warning" : "accent", shell ? g.shell : g.prompt))) + " ";
    if (this.text === "") {
      // The hint goes on the bottom rule, not after the cursor: an IME draws its composition at the
      // cursor, and text to the right of it would run into what is being composed.
      const hint = shell ? "shell command · backspace to leave shell mode" : this.placeholder;
      const label = hint ? ` ${truncate(hint, Math.max(0, width - 6))} ` : "";
      const bottom = label ? paintRule(2) + t.fg("muted", label) + paintRule(width - 2 - stringWidth(label)) : rule;
      return { lines: [rule, prompt, bottom], cursor: { row: 1, col: 2 } };
    }
    const rows = this.layout(width - 2);
    const at = this.rowOf(rows, this.cursor);
    const max = this.opts.maxRows;
    this.top = Math.min(Math.max(this.top, at - max + 1), at, Math.max(0, rows.length - max));
    const shown = rows.slice(this.top, this.top + max);
    const lines = shown.map((r, i) => (this.top + i === 0 ? prompt : "  ") + this.paint(r));
    const col = 2 + stringWidth(this.text.slice(rows[at].start, this.cursor));
    // A scrolled box says which rows it shows, at the right of the bottom rule.
    const note = rows.length > max ? ` ${this.top + 1}–${this.top + shown.length} of ${rows.length} rows ` : "";
    const bottom = note ? paintRule(width - stringWidth(note) - 2) + t.fg("muted", note) + paintRule(2) : rule;
    return { lines: [rule, ...lines, bottom], cursor: { row: 1 + at - this.top, col } };
  }

  private paste(raw: string): void {
    const s = raw.replace(ANSI, "").replace(/\r\n?/g, "\n").replace(/\t/g, "    ").replace(UNSAFE, "");
    const lines = s.split("\n").length;
    // A one-line paste into an empty box is typed text (conhost's paste-burst detection sends fast typing this way).
    if (this.empty && lines === 1 && s.startsWith("!")) return ((this.mode = "shell"), this.insert(s.slice(1)));
    if (lines <= this.opts.pasteLines && s.length <= this.opts.pasteChars) return this.insert(s);
    const base = `pasted ${lines > 1 ? `${lines} lines` : `${s.length.toLocaleString("en-US")} chars`}`;
    let label = `[${base}]`;
    for (let n = 2; this.pastes.has(label) && this.pastes.get(label) !== s; n++) label = `[${base} #${n}]`;
    this.pastes.set(label, s);
    this.insert(label);
  }

  private submit(): EditorResult {
    if (!this.text.trim()) return { kind: "handled" };
    const display = this.text;
    let text = display;
    for (const [label, body] of this.pastes) text = text.split(label).join(body);
    const mode = this.mode;
    this.history.push(this.serialized());
    this.clear();
    return { kind: "submit", text, display, mode };
  }

  private serialized(): string {
    return (this.mode === "shell" ? "!" : "") + this.text;
  }

  /** Up/Down: move a row in the box; past the first or last row, walk the history. */
  private vertical(dir: -1 | 1): EditorResult {
    const rows = this.layout(this.width - 2);
    const at = this.rowOf(rows, this.cursor);
    const to = at + dir;
    if (to < 0 || to >= rows.length) {
      const entry = dir < 0 ? this.history.prev(this.serialized()) : this.history.next();
      if (entry === undefined) return { kind: "handled" };
      this.setText(entry);
      return { kind: "handled" };
    }
    const goal = this.goal ?? stringWidth(this.text.slice(rows[at].start, this.cursor));
    const r = rows[to];
    const last = to + 1 >= rows.length || rows[to + 1].first;
    let best = r.start;
    for (const s of this.stops()) {
      if (s <= r.start) continue;
      if (s > r.end || (s === r.end && !last) || stringWidth(this.text.slice(r.start, s)) > goal) break;
      best = s;
    }
    this.cursor = best;
    this.goal = goal;
    return { kind: "handled" };
  }

  /**
   * Visual rows `width` cells wide, broken after a space where one fits, else between characters
   * but not before a closing mark (`。` `）`): the character before it moves down too.
   */
  private layout(width: number): Row[] {
    const w = Math.max(1, width);
    const rows: Row[] = [];
    const stops = this.stops();
    let ls = 0;
    let k = 0;
    for (const line of this.text.split("\n")) {
      const le = ls + line.length;
      let start = ls;
      let used = 0;
      let brk = -1;
      let first = true;
      while (stops[k] < ls) k++;
      for (let j = k; stops[j + 1] !== undefined && stops[j + 1] <= le; j++) {
        const [a, b] = [stops[j], stops[j + 1]];
        const unit = this.text.slice(a, b);
        const uw = stringWidth(unit);
        if (used + uw > w && used > 0) {
          let end = brk > start ? brk : a;
          if (stringWidth(this.text.slice(end, a)) + uw > w) end = a;
          if (end === a && closesLine(unit)) {
            let i = j - 1;
            const at = (n: number) => this.text.slice(stops[n], stops[n + 1]);
            while (i >= 0 && stops[i] > start && closesLine(at(i))) i--;
            if (i >= 0 && stops[i] > start && !/\s/.test(at(i)) && stringWidth(this.text.slice(stops[i], b)) <= w) end = stops[i];
          }
          rows.push({ start, end, first });
          first = false;
          start = end;
          used = stringWidth(this.text.slice(start, a));
          brk = -1;
        }
        used += uw;
        if (unit === " ") brk = b;
      }
      rows.push({ start, end: le, first });
      if (used >= w && this.cursor === le) rows.push({ start: le, end: le, first: false });
      ls = le + 1;
    }
    return rows;
  }

  private rowOf(rows: Row[], c: number): number {
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const last = i + 1 >= rows.length || rows[i + 1].first;
      if ((r.start <= c && c < r.end) || (c === r.end && last)) return i;
    }
    return rows.length - 1;
  }

  /** A row's text, with chips in the accent colour. */
  private paint(r: Row): string {
    let out = "";
    let at = r.start;
    for (const [a, b] of this.chips()) {
      if (b <= r.start || a >= r.end) continue;
      const [s, e] = [Math.max(a, r.start), Math.min(b, r.end)];
      out += this.text.slice(at, s) + this.opts.theme.fg("accent", this.text.slice(s, e));
      at = e;
    }
    return out + this.text.slice(at, r.end);
  }

  private chips(): [number, number][] {
    return (this.stops(), this.stopsFor.chips);
  }

  /** Offsets the cursor may rest on: grapheme boundaries outside chips. */
  private stops(): number[] {
    if (this.stopsFor.text === this.text) return this.stopsFor.stops;
    const chips: [number, number][] = [];
    for (const label of this.pastes.keys())
      for (let i = this.text.indexOf(label); i >= 0; i = this.text.indexOf(label, i + label.length)) chips.push([i, i + label.length]);
    chips.sort((x, y) => x[0] - y[0]);
    const stops = [0];
    let o = 0;
    for (const g of graphemes(this.text)) {
      o += g.length;
      if (!chips.some(([a, b]) => o > a && o < b)) stops.push(o);
    }
    this.stopsFor = { text: this.text, stops, chips };
    return stops;
  }

  private prev(c: number): number {
    const s = this.stops();
    let i = s.length - 1;
    while (i > 0 && s[i] >= c) i--;
    return Math.min(s[i], c);
  }

  private next(c: number): number {
    return this.stops().find((s) => s > c) ?? this.text.length;
  }

  private wordLeft(c: number): number {
    while (c > 0 && !isWord(this.text.slice(this.prev(c), c))) c = this.prev(c);
    while (c > 0 && isWord(this.text.slice(this.prev(c), c))) c = this.prev(c);
    return c;
  }

  private wordRight(c: number): number {
    const n = this.text.length;
    while (c < n && !isWord(this.text.slice(c, this.next(c)))) c = this.next(c);
    while (c < n && isWord(this.text.slice(c, this.next(c)))) c = this.next(c);
    return c;
  }

  private move(c: number): void {
    this.cursor = c;
    this.goal = null;
  }

  private cut(a: number, b: number): void {
    if (b <= a) return;
    this.text = this.text.slice(0, a) + this.text.slice(b);
    this.cursor = a;
    this.goal = null;
  }

  private kill(a: number, b: number): void {
    if (b > a) this.killed = this.text.slice(a, b);
    this.cut(a, b);
  }
}
