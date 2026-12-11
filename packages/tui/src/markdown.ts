// Markdown for assistant text, streamed: a line becomes final rows when its newline arrives; an
// open code fence or a table being built stays pending (in the live region) until it ends. Every
// line goes through `safe()` first, so no markup can carry an escape sequence to the screen.
import { safe, type Look, type TextRenderer } from "./blocks.js";
import { diffView, parseUnified } from "./diff.js";
import { highlight } from "./highlight.js";
import { fit, wrap } from "./layout.js";
import { clusterWidth, graphemes, kinsoku, stringWidth, truncate } from "./width.js";

const BOLD = 1;
const ITALIC = 2;
const CODE = 4;
const LINK = 8;
const MUTED = 16;
const HEAD = 32;
/** A top-level (h1, h2) heading: bold and in the accent. */
const TOP = 64;

type Cell = { g: string; w: number; f: number };

/** Inline markup of one line: code spans, strong, emphasis, strikethrough, links and autolinks. */
function inline(s: string, base = 0): Cell[] {
  const out: Cell[] = [];
  const add = (text: string, f: number) => {
    for (const g of graphemes(text)) out.push({ g, w: clusterWidth(g), f: f | base });
  };
  let f = 0;
  let i = 0;
  while (i < s.length) {
    const rest = s.slice(i);
    let m: RegExpExecArray | null;
    if (rest[0] === "\\" && /^\\[\\`*_~[\]()#>!|-]/.test(rest)) add(rest[1], f), (i += 2);
    else if ((m = /^(`+)([\s\S]*?[^`])\1(?!`)/.exec(rest))) add(m[2].replace(/^ (.*) $/, "$1"), f | CODE), (i += m[0].length);
    else if ((m = /^\[([^\]]+)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/.exec(rest))) {
      const label = inline(m[1], f | base | LINK);
      out.push(...label);
      if (label.map((c) => c.g).join("") !== m[2]) add(` (${m[2]})`, f | MUTED);
      i += m[0].length;
    } else if (
      (m = /^<((?:https?|file):[^>\s]+)>/.exec(rest)) ||
      (!/\w/.test(s[i - 1] ?? "") && (m = /^https?:\/\/[^\s<>()]*[^\s<>().,;:!?'"]/.exec(rest)))
    )
      add(m[1] ?? m[0], f | LINK), (i += m[0].length);
    else if (
      (m = /^(\*\*|__|~~)(?=\S)/.exec(rest)) &&
      (f & (m[1] === "~~" ? MUTED : BOLD)) === 0 &&
      s.indexOf(m[1], i + 2) > i + 2 &&
      !(m[1] === "__" && /\w/.test(s[i - 1] ?? ""))
    )
      (f |= m[1] === "~~" ? MUTED : BOLD), (i += 2);
    else if ((m = /^(\*\*|__|~~)/.exec(rest)) && f & (m[1] === "~~" ? MUTED : BOLD) && !/\s/.test(s[i - 1]))
      (f &= ~(m[1] === "~~" ? MUTED : BOLD)), (i += 2);
    else if ((m = /^[*_](?=\S)/.exec(rest)) && !(f & ITALIC) && s.indexOf(m[0], i + 1) > i + 1 && !(m[0] === "_" && /\w/.test(s[i - 1] ?? "")))
      (f |= ITALIC), i++;
    else if (/^[*_]/.test(rest) && f & ITALIC && !/\s/.test(s[i - 1]) && !(rest[0] === "_" && /\w/.test(s[i + 1] ?? ""))) (f &= ~ITALIC), i++;
    else add(rest[0], f), i++;
  }
  return out;
}

/**
 * Break cells into rows: the first `width` cells wide, the rest `width - hang` (indented by the
 * caller). Breaks at spaces and between wide characters, never before a closing mark (`kinsoku`).
 */
function wrapCells(cells: Cell[], width: number, hang = 0): Cell[][] {
  // Pieces: a run of spaces, one wide character, or a word.
  const pieces: Cell[][] = [];
  let kind = "";
  for (const c of cells) {
    const k = c.g === " " ? "s" : c.w === 2 ? "w" : "n";
    if (k === kind && k !== "w") pieces[pieces.length - 1].push(c);
    else pieces.push([c]);
    kind = k;
  }
  const rows: Cell[][] = [[]];
  let on: Cell[][] = []; // the pieces on the last row
  let w = 0;
  const room = () => Math.max(1, rows.length === 1 ? width : width - hang);
  const text = (p: Cell[]) => p.map((c) => c.g).join("");
  const cellsW = (p: Cell[]) => p.reduce((n, c) => n + c.w, 0);
  for (const p of pieces) {
    const pw = cellsW(p);
    if (w + pw <= room()) rows[rows.length - 1].push(...p), on.push(p), (w += pw);
    else if (p[0].g === " ") rows.push([]), (w = 0), (on = []);
    else if (pw <= width - hang && w > 0) {
      const moved = on.splice(kinsoku(on.map(text), text(p), width - hang));
      const carry = moved.flat();
      rows[rows.length - 1].splice(rows[rows.length - 1].length - carry.length);
      rows.push([...carry, ...p]);
      on = [...moved, p];
      w = cellsW(carry) + pw;
    } else {
      on = [];
      for (const c of p) {
        if (w + c.w > room() && w > 0) rows.push([]), (w = 0);
        rows[rows.length - 1].push(c);
        w += c.w;
      }
    }
  }
  return rows.map((r) => {
    while (r.length && r[r.length - 1].g === " ") r.pop();
    return r;
  });
}

function paint(cells: Cell[], { theme: t }: Look): string {
  let out = "";
  for (let i = 0; i < cells.length; ) {
    const f = cells[i].f;
    let text = "";
    while (i < cells.length && cells[i].f === f) text += cells[i++].g;
    if (f & (CODE | LINK) || (f & TOP && !(f & MUTED))) text = t.fg("accent", text);
    if (f & LINK) text = t.underline(text);
    if (f & MUTED) text = t.fg("muted", text);
    if (f & ITALIC) text = t.italic(text);
    if (f & (BOLD | HEAD)) text = t.bold(text);
    out += text;
  }
  return out;
}

/**
 * Inline-styled text wrapped to `width`, after a plain `lead` (drawn through `style`) on the first
 * row; each row after the first is indented by `hang` spaces.
 */
function para(text: string, width: number, look: Look, lead = "", hang = stringWidth(lead), base = 0, style = (s: string) => s): string[] {
  return wrapCells(inline(text, base), width - stringWidth(lead), hang - stringWidth(lead)).map((r, i) =>
    i ? " ".repeat(hang) + paint(r, look) : style(lead) + paint(r, look),
  );
}

/** Table cells of a `| a | b |` row; pipes escaped as `\|` stay in the cell. */
const cellsOf = (row: string) =>
  row
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "")
    .split(/(?<!\\)\|/)
    .map((c) => c.trim().replace(/\\\|/g, "|"));
const SEPARATOR = /^\s*\|?\s*:?-+:?\s*(\|\s*:?-+:?\s*)*\|?\s*$/;

/** A table in a muted box, the header bold, columns narrowed (widest first) until it fits `width`. */
function table(lines: string[], width: number, look: Look): string[] {
  if (lines.length < 2 || !SEPARATOR.test(lines[1])) return lines.flatMap((l) => para(l, width, look));
  const { theme: t, glyphs: g } = look;
  const align = cellsOf(lines[1]).map((c) => (c.endsWith(":") ? (c.startsWith(":") ? "c" : "r") : "l"));
  const rows = [lines[0], ...lines.slice(2)].map((l) => cellsOf(l).map((c) => paint(inline(c), look)));
  const n = align.length;
  const widths = Array.from({ length: n }, (_, j) => Math.max(3, ...rows.map((r) => stringWidth(r[j] ?? ""))));
  // Each column takes its width plus `│ ` and a trailing space; the last `│` takes one more cell.
  while (widths.reduce((a, b) => a + b, 0) + 3 * n + 1 > width && Math.max(...widths) > 3) widths[widths.indexOf(Math.max(...widths))]--;
  const cell = (s: string, j: number) => {
    const c = truncate(s, widths[j], look.glyphs.ellipsis);
    const gap = widths[j] - stringWidth(c);
    return align[j] === "r" ? " ".repeat(gap) + c : align[j] === "c" ? fit(" ".repeat(gap >> 1) + c, widths[j]) : fit(c, widths[j]);
  };
  const bar = t.fg("muted", g.vertical);
  const line = (r: string[], head = false) =>
    `${bar} ${r
      .slice(0, n)
      .concat(Array(Math.max(0, n - r.length)).fill(""))
      .map((c, j) => (head ? t.bold(cell(c, j)) : cell(c, j)))
      .join(` ${bar} `)} ${bar}`;
  const rule = (l: string, m: string, r: string) => t.fg("muted", l + widths.map((w) => g.horizontal.repeat(w + 2)).join(m) + r);
  return [
    rule(g.topLeft, g.teeDown, g.topRight),
    line(rows[0], true),
    rule(g.teeRight, g.cross, g.teeLeft),
    ...rows.slice(1).map((r) => line(r)),
    rule(g.bottomLeft, g.teeUp, g.bottomRight),
  ].map((r) => truncate(r, width));
}

/** Fenced code: its language as a muted label row, then the code indented 2, highlighted. */
function fenceRows(lang: string, lines: string[], width: number, look: Look): string[] {
  const hunks = lang === "diff" || lang === "patch" ? parseUnified(lines.join("\n")) : [];
  const body = hunks.length
    ? diffView(
        hunks.map((h) => h.rows),
        width - 2,
        look,
      )
    : highlight(lines, lang, look.theme);
  const label = lang ? [look.theme.fg("muted", truncate(lang, width, look.glyphs.ellipsis))] : [];
  return [...label, ...body.flatMap((l) => wrap(l, width - 2)).map((l) => "  " + l)];
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/;
const HEADING = /^ {0,3}#{1,6}\s/;

/**
 * Feed assistant text as it streams in; `push` returns rows that are final (commit them), and
 * `pending()` the rows still open (draw them in the live region). `end()` closes what is left.
 * Pushing the same text in any chunk sizes gives the same rows.
 */
export class MarkdownStream {
  private partial = "";
  private fence: { marker: string; lang: string; lines: string[] } | null = null;
  private tableLines: string[] = [];
  private gap = false;
  private started = false;

  /** Prose wraps at `width`; code blocks and tables may use `full` (default: `width`). */
  private readonly full: number;

  constructor(
    private readonly width: number,
    private readonly look: Look,
    full?: number,
  ) {
    this.full = Math.max(width, full ?? width);
  }

  push(text: string): string[] {
    const parts = (this.partial + text).split("\n");
    this.partial = parts.pop()!;
    return parts.flatMap((l) => this.line(safe(l.replace(/\r$/, ""))));
  }

  pending(): string[] {
    if (this.fence)
      return this.space(
        fenceRows(this.fence.lang, this.partial ? [...this.fence.lines, safe(this.partial)] : this.fence.lines, this.full, this.look),
        true,
      );
    const rows = this.tableLines.length ? table(this.tableLines, this.full, this.look) : [];
    const line = safe(this.partial);
    if (!line.trim()) return rows.length ? this.space(rows, true) : [];
    if (this.tableLines.length && line.trimStart().startsWith("|")) return this.space(table([...this.tableLines, line], this.full, this.look), true);
    return this.space([...rows, ...(rows.length ? [""] : []), ...this.block(line)], true, this.gap || (!rows.length && HEADING.test(line)));
  }

  end(): string[] {
    const rows = this.partial ? this.push("\n") : [];
    if (this.fence) rows.push(...this.space(fenceRows(this.fence.lang, this.fence.lines, this.full, this.look))), (this.fence = null);
    return rows.concat(this.flushTable());
  }

  /** Put one blank row between blocks (and above every heading), none at the start. */
  private space(rows: string[], peek = false, gap = this.gap): string[] {
    if (!rows.length) return rows;
    const out = gap && this.started ? ["", ...rows] : rows;
    if (!peek) (this.gap = false), (this.started = true);
    return out;
  }

  private flushTable(): string[] {
    if (!this.tableLines.length) return [];
    const rows = table(this.tableLines, this.full, this.look);
    this.tableLines = [];
    return this.space(rows);
  }

  private line(l: string): string[] {
    if (this.fence) {
      const close = FENCE.exec(l);
      if (close && close[1][0] === this.fence.marker[0] && close[1].length >= this.fence.marker.length && !close[2]) {
        const rows = this.space(fenceRows(this.fence.lang, this.fence.lines, this.full, this.look));
        this.fence = null;
        return rows;
      }
      this.fence.lines.push(l);
      return [];
    }
    if (l.trimStart().startsWith("|")) return (this.tableLines.push(l), []);
    const rows = this.flushTable();
    if (!l.trim()) return ((this.gap = true), rows);
    const open = FENCE.exec(l);
    if (open) return ((this.fence = { marker: open[1], lang: open[2].toLowerCase(), lines: [] }), rows);
    if (HEADING.test(l)) this.gap = true;
    return rows.concat(this.space(this.block(l)));
  }

  /** One line outside fences and tables: heading, rule, quote, list item or paragraph. */
  private block(l: string): string[] {
    const { width: w, look } = this;
    const t = look.theme;
    let m: RegExpExecArray | null;
    if ((m = /^ {0,3}(#{1,6})\s+(.*?)(?:\s+#+)?\s*$/.exec(l))) return para(m[2], w, look, "", 0, HEAD | (m[1].length <= 2 ? TOP : 0));
    if (/^ {0,3}([-*_])(\s*\1){2,}\s*$/.test(l)) return [t.fg("rule", look.glyphs.horizontal.repeat(Math.min(w, 40)))];
    if ((m = /^ {0,3}((?:>\s?)+)(.*)$/.exec(l))) {
      const bar = t.fg("muted", look.glyphs.vertical) + " ";
      return para(m[2], w - 2, look, "", 0, ITALIC).map((r) => bar + r);
    }
    if ((m = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(l))) {
      const depth = Math.min(4, Math.floor(m[1].replace(/\t/g, "    ").length / 2));
      const marker = /\d/.test(m[2]) ? m[2] : depth % 2 ? look.glyphs.subBullet : look.glyphs.bullet;
      const indent = "  ".repeat(depth);
      return para(m[3], w, look, indent + marker + " ", undefined, 0, () => indent + t.fg("muted", marker) + " ");
    }
    const indent = /^\s*/.exec(l)![0].length;
    return para(l.trim(), w, look, " ".repeat(Math.min(indent, 8)));
  }
}

/** Whole-message markdown, for text that is already complete. */
export const markdown: TextRenderer = (text, width, look, full) => {
  const s = new MarkdownStream(width, look, full);
  return [...s.push(text), ...s.end()];
};
