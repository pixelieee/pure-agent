// How many terminal cells a string takes. Text is split into grapheme clusters (what a user sees
// as one character); a cluster is as wide as its first visible code point, two cells for East Asian
// Wide/Fullwidth and emoji presentation, one for ambiguous characters unless `ambiguousWide` is on.
import { AMBIGUOUS, WIDE } from "./width-table.js";

function decode(table: string): Uint32Array {
  const parts = table.split(",").filter(Boolean);
  const out = new Uint32Array(parts.length * 2);
  let prev = 0;
  parts.forEach((p, i) => {
    const [gap, len] = p.split(".").map((n) => parseInt(n, 36));
    out[i * 2] = prev + gap;
    out[i * 2 + 1] = prev = prev + gap + len;
  });
  return out;
}
const wide = decode(WIDE);
const ambiguous = decode(AMBIGUOUS);

function inTable(t: Uint32Array, cp: number): boolean {
  let lo = 0;
  let hi = t.length / 2 - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (cp < t[mid * 2]) hi = mid - 1;
    else if (cp > t[mid * 2 + 1]) lo = mid + 1;
    else return true;
  }
  return false;
}

let ambiguousWide = false;
/** Count East Asian Ambiguous characters (`±`, `→`, `…` in CJK fonts) as two cells (`ui.ambiguousWide`). */
export function setAmbiguousWide(on: boolean): void {
  ambiguousWide = on;
}

// Combining marks, format characters (ZWJ, ZWSP, bidi controls), variation selectors, and the
// conjoining Hangul vowels and finals that join the syllable before them.
const ZERO = /^[\p{Mn}\p{Me}\p{Cf}ᅠ-ᇿힰ-퟿]$/u;
const EMOJI = /^\p{Emoji}$/u;

/** Width of one code point: 0, 1 or 2. Control characters count as 0; callers pass text through `safe()` first. */
export function codePointWidth(cp: number): number {
  if (cp >= 0x20 && cp < 0x7f) return 1;
  if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return 0;
  if (ZERO.test(String.fromCodePoint(cp))) return 0;
  if (inTable(wide, cp)) return 2;
  if (ambiguousWide && inTable(ambiguous, cp)) return 2;
  return 1;
}

/** Width of one grapheme cluster. */
export function clusterWidth(g: string): number {
  const first = g.codePointAt(0) ?? 0;
  if (g.length === 1 || (g.length === 2 && first > 0xffff)) return codePointWidth(first);
  let w = 0;
  for (const ch of g) if ((w = codePointWidth(ch.codePointAt(0)!))) break;
  // VS16 asks for emoji presentation (❤️, 1️⃣); a pair of regional indicators is a flag.
  if (w === 1 && g.includes("️") && EMOJI.test(String.fromCodePoint(first))) return 2;
  if (first >= 0x1f1e6 && first <= 0x1f1ff && g.length >= 4) return 2;
  return w;
}

/** Characters that are not assigned yet, and circled numbers (U+3248 on), which older tables have as wide. */
const MAYBE_WIDE = /^[\p{Cn}\u3248-\u324f]$/u;

/**
 * The most cells that a cluster takes where a terminal draws its characters one by one, as many do. A terminal with older
 * tables than ours gives a cell to a mark that it does not know, and two to some others.
 */
const apartWidth = (g: string): number =>
  Array.from(g).reduce((n, ch) => n + (MAYBE_WIDE.test(ch) ? 2 : Math.max(1, codePointWidth(ch.codePointAt(0)!))), 0);

/** With `apart`, a cluster of more cells is taken apart; up to here (a letter with marks, most emoji) it stays whole. */
const WHOLE = 4;

/** CSI, OSC (hyperlinks, titles), and two-character escape sequences. */
export const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[()#][0-9A-Za-z]|[0-~])/g;

export const stripAnsi = (s: string) => s.replace(ANSI, "");

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });
/** Grapheme clusters of a string that holds no escape sequences (printable ASCII skips the segmenter: it is hot). */
export const graphemes = (s: string): string[] => (/^[\x20-\x7e]*$/.test(s) ? s.split("") : Array.from(segmenter.segment(s), (x) => x.segment));

/** Tabs stop every 8 cells, counted from the start of the string (lines are drawn from column 0). */
export const TAB = 8;

/** Cells a string takes on screen; escape sequences take none, a tab runs to the next tab stop. `apart`: see tokens. */
export function stringWidth(s: string, apart = false): number {
  if (/^[\x20-\x7e]*$/.test(s)) return s.length;
  let w = 0;
  for (const g of graphemes(stripAnsi(s))) w += g === "\t" ? TAB - (w % TAB) : apart ? apartWidth(g) : clusterWidth(g);
  return w;
}

/**
 * Split a string into escape sequences and grapheme clusters with their widths, in order, so callers
 * can cut it at a cell boundary without breaking a sequence or a cluster. Tabs become the spaces
 * they stand for, so output never depends on the terminal's own tab stops.
 *
 * Terminals differ in which characters they join, and in their tables. With `apart`, each cluster has the most cells that
 * one may take, and a long one comes as its characters, so that a row fits in all of them.
 */
export function tokens(s: string, apart = false): { text: string; width: number; esc: boolean }[] {
  const out: { text: string; width: number; esc: boolean }[] = [];
  let last = 0;
  let col = 0;
  const plain = (end: number) => {
    for (const g of graphemes(s.slice(last, end))) {
      const width = g === "\t" ? TAB - (col % TAB) : apart ? apartWidth(g) : clusterWidth(g);
      col += width;
      if (apart && g !== "\t" && width > WHOLE) for (const text of g) out.push({ text, width: apartWidth(text), esc: false });
      else out.push({ text: g === "\t" ? " ".repeat(width) : g, width, esc: false });
    }
  };
  for (const m of s.matchAll(ANSI)) {
    plain(m.index);
    out.push({ text: m[0], width: 0, esc: true });
    last = m.index + m[0].length;
  }
  plain(s.length);
  return out;
}

// Marks that may not start a line (simple kinsoku): closing brackets and quotes, and sentence
// punctuation, full-width and ASCII.
const CLOSING = /^[，。、．：；！？）］｝〕〉》」』】〗〙〟’”…‥・,.:;!?)\]}]/u;

/** True when `s` starts with a mark that may not start a line (`，` `。` `、` `）` `」` `！` `？` …). */
export const closesLine = (s: string): boolean => CLOSING.test(s);

/**
 * Simple kinsoku for a row of `pieces` (words, runs of spaces, single wide characters) about to
 * break before `next`: the index from which pieces move down with it, so that a closing mark never
 * starts a row. The character before the mark (and any marks between) comes along, unless that
 * would empty the row, start the new row with a space, or not fit in `room` cells.
 */
export function kinsoku(pieces: string[], next: string, room: number): number {
  if (!closesLine(next)) return pieces.length;
  let k = pieces.length - 1;
  while (k > 0 && closesLine(pieces[k])) k--;
  return k > 0 && !/^\s/.test(pieces[k]) && stringWidth(pieces.slice(k).join("") + next) <= room ? k : pieces.length;
}

/**
 * Cut a string to at most `max` cells, ending with `ellipsis` when something was cut. Escape
 * sequences are kept, so styles opened before the cut still close after it. `apart`: see tokens.
 */
export function truncate(s: string, max: number, ellipsis = "…", apart = false): string {
  if (stringWidth(s, apart) <= max)
    return s.includes("\t")
      ? tokens(s)
          .map((t) => t.text)
          .join("")
      : s;
  const room = max - stringWidth(ellipsis);
  if (room < 0) return "";
  let out = "";
  let w = 0;
  let cut = false;
  for (const t of tokens(s, apart)) {
    if (t.esc) out += t.text;
    else if (!cut && w + t.width <= room) (out += t.text), (w += t.width);
    else if (!cut) (out += ellipsis), (cut = true);
  }
  return out;
}
