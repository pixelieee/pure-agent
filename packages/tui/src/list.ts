// The list shared by the slash menu, the @file list and the pickers: a selection that scrolls
// inside a fixed number of rows, rows drawn as a padded label column and a muted description cut
// with `…`, `↑ n more` / `↓ n more` counters, and fuzzy matching with the matched characters bold.
import type { Look } from "./blocks.js";
import { graphemes, stringWidth, truncate } from "./width.js";

export interface ListRow {
  label: string;
  description?: string;
  /**
   * Muted columns kept whole at the end of the row (a model's context window and efforts): the
   * description is cut first to make room, then the label.
   */
  aside?: string;
  /** Muted text after the label, e.g. `(current)`. */
  tag?: string;
  /** UTF-16 offsets in `label` to draw bold (fuzzy matches). */
  highlight?: number[];
  /** Draw the whole row muted (a deprecated model, a directory hint). */
  dim?: boolean;
}

/** Which row is selected and which rows are visible. */
export class ListState {
  selected = 0;
  top = 0;
  count = 0;
  constructor(public rows = 6) {}

  /** A new list: select `selected` (default the first row) and scroll it into view. */
  reset(count: number, selected = 0): void {
    this.count = count;
    this.top = 0;
    this.selected = Math.max(0, Math.min(selected, count - 1));
    this.scroll();
  }

  /** Move by `delta` rows; up from the first row wraps to the last and back. */
  move(delta: number): void {
    if (!this.count) return;
    this.selected = (((this.selected + delta) % this.count) + this.count) % this.count;
    this.scroll();
  }

  /** Move a page, stopping at the ends. */
  page(dir: -1 | 1): void {
    this.go(this.selected + dir * this.rows);
  }

  go(i: number): void {
    this.selected = Math.max(0, Math.min(i, this.count - 1));
    this.scroll();
  }

  private scroll(): void {
    this.top = Math.max(0, Math.min(this.top, this.selected, this.count - this.rows));
    if (this.selected >= this.top + this.rows) this.top = this.selected - this.rows + 1;
  }

  /** Common list keys; true when the key was one of them. */
  key(id: string): boolean {
    const moves: Record<string, () => void> = {
      up: () => this.move(-1),
      "ctrl+p": () => this.move(-1),
      down: () => this.move(1),
      "ctrl+n": () => this.move(1),
      pageup: () => this.page(-1),
      pagedown: () => this.page(1),
      home: () => this.go(0),
      end: () => this.go(this.count - 1),
    };
    return moves[id] ? (moves[id](), true) : false;
  }
}

export interface ListOptions {
  /** Cells before the selection marker. */
  indent?: number;
  /** Prefix rows with `1.`, `2.`, … */
  numbered?: boolean;
  /** Most cells the label column may take; the rest goes to the description. */
  maxLabel?: number;
  /** Shown when there are no rows. */
  empty?: string;
}

/** The visible rows, with counters above and below when the list is longer than its window. */
export function renderList(rows: ListRow[], state: ListState, width: number, { theme: t, glyphs: g }: Look, opts: ListOptions = {}): string[] {
  const pad = " ".repeat(opts.indent ?? 2);
  if (!rows.length) return [pad + "  " + t.fg("muted", opts.empty ?? "no matches")];
  const num = (i: number) => (opts.numbered ? `${i + 1}.`.padStart(String(rows.length).length + 1) + " " : "");
  const head = (r: ListRow) => stringWidth(r.label) + (r.tag ? 1 + stringWidth(r.tag) : 0);
  const room = width - pad.length - 2 - stringWidth(num(rows.length - 1));
  const asideW = Math.max(0, ...rows.map((r) => (r.aside ? stringWidth(r.aside) + 2 : 0)));
  const widest = Math.max(...rows.map(head));
  let col = Math.min(widest, opts.maxLabel ?? Math.floor(room * 0.45), room);
  let descW = Math.min(Math.max(0, ...rows.map((r) => stringWidth(r.description ?? ""))), room - col - 2 - asideW);
  // Beside an aside, a description too narrow to read is dropped and the label takes its room;
  // the label gives way only after that, and the aside keeps its whole width.
  if (asideW && descW < 8) (descW = 0), (col = Math.max(Math.min(8, col), Math.min(widest, room - asideW)));
  const out: string[] = [];
  const end = Math.min(rows.length, state.top + state.rows);
  const counter = (n: number, arrow: string) => pad + "  " + " ".repeat(stringWidth(num(0))) + t.fg("muted", `${arrow} ${n} more`);
  if (rows.length > state.rows) out.push(state.top ? counter(state.top, "↑") : "");
  for (let i = state.top; i < end; i++) {
    const r = rows[i];
    const on = i === state.selected;
    const mark = on ? t.fg("accent", g.prompt) + " " : "  ";
    // The selected label is bold already, so only the others show the matched characters.
    // A tag that fits beside at least 8 cells of the label stays; the label is cut for it.
    const tagW = r.tag && col - stringWidth(r.tag) - 1 >= Math.min(8, stringWidth(r.label)) ? stringWidth(r.tag) + 1 : 0;
    const cut = truncate(r.label, col - tagW);
    const label = on ? t.bold(t.fg("accent", cut)) : r.dim ? t.fg("muted", cut) : boldMatches(cut, r.highlight, t.bold);
    const tag = tagW ? " " + t.fg("muted", r.tag!) : "";
    const used = stringWidth(cut) + tagW;
    const text = descW > 3 ? truncate(r.description ?? "", descW) : "";
    const aside = r.aside
      ? (text || descW > 3 ? " ".repeat(Math.max(0, descW - stringWidth(text))) + "  " : "") + truncate(r.aside, room - col - 2)
      : "";
    const rest = text || aside ? " ".repeat(col - used + 2) + t.fg("muted", (text + aside).trimEnd()) : "";
    out.push(pad + mark + t.fg(on ? "accent" : "muted", num(i)) + label + tag + rest);
  }
  if (rows.length > state.rows) out.push(end < rows.length ? counter(rows.length - end, "↓") : "");
  return out;
}

/** Bold the graphemes of `s` that start at one of `at` (offsets into `s`). */
function boldMatches(s: string, at: number[] | undefined, bold: (s: string) => string): string {
  if (!at?.length) return s;
  const set = new Set(at);
  let out = "";
  let o = 0;
  for (const ch of graphemes(s)) {
    out += set.has(o) ? bold(ch) : ch;
    o += ch.length;
  }
  return out;
}

/**
 * Fuzzy match: every character of `query` appears in `text` in order, case-insensitively. Higher
 * scores for matches at the start, after a separator (`/ - _ .` or a space), and in runs; shorter
 * texts win ties. Returns null when it doesn't match.
 */
export function fuzzy(query: string, text: string): { score: number; positions: number[] } | null {
  const q = query.toLowerCase();
  const s = text.toLowerCase();
  if (!q) return { score: 0, positions: [] };
  const exact = s.indexOf(q);
  if (exact >= 0) {
    const atStart = exact === 0 || /[\/\-_. ]/.test(s[exact - 1]);
    const positions = Array.from({ length: q.length }, (_, i) => exact + i);
    return { score: 100 + (exact === 0 ? 50 : atStart ? 30 : 0) + q.length * 6 - s.length * 0.1, positions };
  }
  // Two greedy scans, one taking each character at the next word start when there is one; the better wins.
  const starts = (i: number) => i === 0 || /[\/\-_. ]/.test(s[i - 1]);
  let best: { score: number; positions: number[] } | null = null;
  for (const preferStarts of [true, false]) {
    const positions: number[] = [];
    let score = 0;
    let i = 0;
    for (const ch of q) {
      let at = s.indexOf(ch, i);
      if (preferStarts) {
        let k = at;
        while (k >= 0 && !starts(k)) k = s.indexOf(ch, k + 1);
        if (k >= 0) at = k;
      }
      if (at < 0) return best;
      score += 1 + (positions.at(-1) === at - 1 ? 5 : 0) + (starts(at) ? 8 : 0);
      positions.push(at);
      i = at + 1;
    }
    if (!best || score > best.score) best = { score, positions };
  }
  return best && { score: best.score - s.length * 0.1, positions: best.positions };
}
