// Unified diffs for the transcript: hunks with 3 lines of context, old and new line numbers, a
// `+`/`−` gutter, full-width add/delete tints, and the changed words of a one-for-one changed line
// marked on a stronger tint. Built from two texts or parsed from `git diff` output.
import { lineDiff, safe, type Look } from "./blocks.js";
import { Highlighter, languageOf } from "./highlight.js";
import { wrap } from "./layout.js";
import type { BgToken } from "./theme.js";
import { graphemes, stringWidth, truncate } from "./width.js";

export interface DiffRow {
  op: " " | "+" | "-";
  text: string;
  /** Line number in the old text (context and deleted rows). */
  old?: number;
  /** Line number in the new text (context and added rows). */
  new?: number;
}

/** Hunks of the change from `before` to `after`, numbered from `oldStart` and `newStart`. */
export function diffHunks(before: string, after: string, context = 3, oldStart = 1, newStart = 1): DiffRow[][] {
  return hunksFromLines(lineDiff(before, after), context, oldStart, newStart);
}

/** Number an ordered line diff and join changes whose context touches. */
export function hunksFromLines(diff: Iterable<Pick<DiffRow, "op" | "text">>, context = 3, oldStart = 1, newStart = 1): DiffRow[][] {
  let o = oldStart;
  let n = newStart;
  const rows: DiffRow[] = Array.from(diff, ({ op, text }) =>
    op === " " ? { op, text, old: o++, new: n++ } : op === "-" ? { op, text, old: o++ } : { op, text, new: n++ },
  );
  // Keep each context row within `context` rows of a change.
  const near = rows.map(() => false);
  rows.forEach((r, i) => {
    if (r.op !== " ") for (let j = Math.max(0, i - context); j <= Math.min(rows.length - 1, i + context); j++) near[j] = true;
  });
  const hunks: DiffRow[][] = [];
  rows.forEach((r, i) => {
    if (!near[i]) return;
    if (i === 0 || !near[i - 1]) hunks.push([]);
    hunks[hunks.length - 1].push(r);
  });
  return hunks;
}

/** The hunks of `git diff` output for one or more files; `file` names the file each hunk belongs to. */
export function parseUnified(text: string): { file: string; rows: DiffRow[] }[] {
  const out: { file: string; rows: DiffRow[] }[] = [];
  let file = "";
  let o = 0;
  let n = 0;
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const head = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (head) (o = +head[1]), (n = +head[2]), out.push({ file, rows: [] });
    else if (/^\+\+\+ (?:b\/)?(.*)/.test(line) && !out.at(-1)?.rows.length) file = line.replace(/^\+\+\+ (?:b\/)?/, "");
    else if (/^diff --git /.test(line)) file = line.replace(/^diff --git a\/.* b\//, "");
    else if (out.length && /^[ +-]/.test(line)) {
      const op = line[0] as DiffRow["op"];
      out[out.length - 1].rows.push(
        op === " "
          ? { op, text: line.slice(1), old: o++, new: n++ }
          : op === "-"
            ? { op, text: line.slice(1), old: o++ }
            : { op, text: line.slice(1), new: n++ },
      );
    }
  }
  return out.filter((h) => h.rows.length);
}

/** The places in a string between two characters as a user sees them, its start and end included. */
function edges(s: string): Set<number> {
  let at = 0;
  return new Set([0, ...graphemes(s).map((g) => (at += g.length))]);
}

/** The middle of `a` and `b` that differs, cut at word edges and never inside a character: [common prefix length, common suffix length]. */
function changedSpan(a: string, b: string): [number, number] {
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  while (p > 0 && /\w/.test(a[p - 1]) && (/\w/.test(a[p] ?? "") || /\w/.test(b[p] ?? ""))) p--;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  while (s > 0 && /\w/.test(a[a.length - s]) && (/\w/.test(a[a.length - 1 - s] ?? "") || /\w/.test(b[b.length - 1 - s] ?? ""))) s--;
  const [inA, inB] = [edges(a), edges(b)];
  while (!inA.has(p) || !inB.has(p)) p--;
  while (!inA.has(a.length - s) || !inB.has(b.length - s)) s--;
  return [p, s];
}

export interface DiffViewOptions {
  /** Language for syntax colours (a fence tag or file extension). */
  lang?: string;
  /** All of every line, for the approval prompt: long ones wrap instead of being cut, and comments look like code. */
  whole?: boolean;
}

/**
 * Rows for hunks of a diff, `width` cells wide: `  41  42 + text`, added and deleted rows tinted
 * across the full width, hunks separated by a muted `…` row. Text is made safe and cut to fit, or
 * wrapped (`whole`): a row that goes on from the one above has a mark in place of the numbers.
 */
export function diffView(hunks: DiffRow[][], width: number, { theme: t, glyphs: g }: Look, opts: DiffViewOptions = {}): string[] {
  const last = hunks.flat().reduce((m, r) => Math.max(m, r.old ?? 0, r.new ?? 0), 0);
  const nw = Math.max(2, String(last).length);
  const num = (v?: number) => (v === undefined ? " ".repeat(nw) : String(v).padStart(nw));
  const lang = opts.lang ? languageOf(opts.lang) : undefined;
  const room = Math.max(1, width - (2 * nw + 4));
  const clean = (text: string) => (opts.whole ? safe(text) : truncate(safe(text), room, g.ellipsis));
  const goesOn = g.followUp.padStart(2 * nw + 1) + " ";
  const out: string[] = [];
  for (const [h, rows] of hunks.entries()) {
    if (h) out.push(t.fg("muted", g.ellipsis.padStart(nw)));
    const paint = new Highlighter(lang, t, { plainComments: opts.whole });
    rows.forEach((r, i) => {
      const text = clean(r.text);
      const split = (body: string) => (opts.whole ? wrap(body, room, true) : [body]);
      const gutter = (part: number) => t.fg("muted", part ? goesOn : `${num(r.old)} ${num(r.new)} `);
      if (r.op === " ") return split(paint.line(text)).forEach((part, k) => out.push(gutter(k) + "  " + part));
      const add = r.op === "+";
      const bg: BgToken = add ? "diffAddBg" : "diffDelBg";
      // One deleted row followed by one added row (or the reverse): mark the words that changed.
      const pair = add
        ? rows[i - 1]?.op === "-" && rows[i - 2]?.op !== "-" && rows[i + 1]?.op !== "+" && rows[i - 1]
        : rows[i + 1]?.op === "+" && rows[i - 1]?.op !== "-" && rows[i + 2]?.op !== "+" && rows[i + 1];
      let body = paint.line(text);
      if (pair) {
        const other = clean(pair.text);
        const [p, s] = changedSpan(text, other);
        if (p + s < text.length && p + s > 0) {
          const word = t.bg(add ? "diffAddWordBg" : "diffDelWordBg", text.slice(p, text.length - s));
          body = t.bg(bg, text.slice(0, p)) + word + t.bg(bg, text.slice(text.length - s));
        }
      }
      const sign = t.fg(add ? "diffAdd" : "diffDel", add ? "+" : g.diffDel);
      for (const [k, part] of split(body).entries()) {
        const pad = " ".repeat(Math.max(0, room - stringWidth(part, opts.whole)));
        out.push(t.bg(bg, gutter(k) + sign + " ") + t.bg(bg, part) + t.bg(bg, pad));
      }
    });
  }
  return out;
}
