// Line helpers measured in cells: pad, wrap, two-sided rows and boxes. All are ANSI-aware.
import type { Glyphs } from "./glyphs.js";
import { stringWidth, tokens, truncate } from "./width.js";

const SGR = /^\x1b\[[0-9;:]*m$/;

/** The SGR code that ends each style: 22 ends bold and dim, 39 a colour. */
const CLOSED_BY: Record<number, number> = { 1: 22, 2: 22, 3: 23, 4: 24, 5: 25, 6: 25, 7: 27, 8: 28, 9: 29, 21: 24, 38: 39, 48: 49, 53: 55, 58: 59 };

/** Follow one SGR sequence: `open` has the parameters of each style that is on, at most one per kind. */
function follow(open: Map<string, string>, sgr: string): void {
  const codes = sgr.slice(2, -1).split(";");
  for (let i = 0; i < codes.length; i++) {
    const n = Number.parseInt(codes[i] || "0", 10);
    // An extended colour: 38;5;n or 38;2;r;g;b, or all of it in one parameter with colons.
    const size = (n === 38 || n === 48 || n === 58) && !codes[i].includes(":") ? ({ 5: 3, 2: 5 }[codes[i + 1]] ?? 1) : 1;
    const colour = (from: number) => n >= from && n < from + 8;
    const ends = colour(30) || colour(90) ? 39 : colour(40) || colour(100) ? 49 : CLOSED_BY[n];
    if (n === 0) open.clear();
    else if (ends) open.set(ends === 22 ? `22 ${n}` : String(ends), codes.slice(i, i + size).join(";"));
    else if (n === 22) open.delete("22 1"), open.delete("22 2");
    else open.delete(String(n));
    i += size - 1;
  }
}

/** Pad with spaces to exactly `width` cells, cutting with an ellipsis if longer. */
export function fit(line: string, width: number): string {
  const s = truncate(line, width);
  return s + " ".repeat(Math.max(0, width - stringWidth(s)));
}

/**
 * Break a line into rows of at most `width` cells, never inside a grapheme cluster. Styles carry
 * over: each row that ends inside a style is reset, and the next row opens again what is still on.
 * `apart` counts a cluster as a terminal draws it that does not join its characters (see tokens).
 */
export function wrap(line: string, width: number, apart = false): string[] {
  const rows: string[] = [];
  const open = new Map<string, string>();
  let row = "";
  let w = 0;
  for (const t of tokens(line, apart)) {
    if (t.esc) {
      row += t.text;
      if (SGR.test(t.text)) follow(open, t.text);
      continue;
    }
    if (w + t.width > width && w > 0) {
      rows.push(open.size ? row + "\x1b[0m" : row);
      row = Array.from(open.values(), (codes) => `\x1b[${codes}m`).join("");
      w = 0;
    }
    row += t.text;
    w += t.width;
  }
  rows.push(row);
  return rows;
}

/**
 * Rows that `breakLine` made of a line's plain text, with the styles of `line` on them again. They may lack the white space
 * where the line was broken. Styles carry over as in `wrap`; other escape sequences are left out.
 */
export function restyle(line: string, breakLine: (plain: string) => string[]): string[] {
  const parts = tokens(line);
  const plain = parts.filter((t) => !t.esc).map((t) => t.text);
  const open = new Map<string, string>();
  let at = 0;
  return breakLine(plain.join("")).map((row) => {
    let out = Array.from(open.values(), (codes) => `\x1b[${codes}m`).join("");
    let rest = row;
    while (rest && at < parts.length) {
      const t = parts[at++];
      if (t.esc && SGR.test(t.text)) {
        out += t.text;
        follow(open, t.text);
      } else if (!t.esc && rest.startsWith(t.text)) {
        out += t.text;
        rest = rest.slice(t.text.length);
      }
    }
    // What closes a style right after the row belongs to it.
    for (; parts[at]?.esc; at++)
      if (SGR.test(parts[at].text)) {
        out += parts[at].text;
        follow(open, parts[at].text);
      }
    return open.size ? out + "\x1b[0m" : out;
  });
}

/** `left` and `right` on one row of `width` cells; `right` is dropped before `left` is cut. */
export function spread(left: string, right: string, width: number): string {
  const gap = width - stringWidth(left) - stringWidth(right);
  return gap >= 1 ? left + " ".repeat(gap) + right : truncate(left, width);
}

/** A rounded box `width` cells wide around `lines`, with an optional title in the top border. */
export function box(lines: string[], width: number, g: Glyphs, opts: { title?: string; border?: (s: string) => string } = {}): string[] {
  const paint = opts.border ?? ((s: string) => s);
  const inner = Math.max(0, width - 2);
  const title = opts.title ? truncate(` ${opts.title} `, Math.max(0, inner - 1)) : "";
  const top = g.horizontal + title + g.horizontal.repeat(Math.max(0, inner - 1 - stringWidth(title)));
  return [
    paint(g.topLeft + (title ? top : g.horizontal.repeat(inner)) + g.topRight),
    ...lines.map((l) => paint(g.vertical) + " " + fit(l, Math.max(0, inner - 2)) + " " + paint(g.vertical)),
    paint(g.bottomLeft + g.horizontal.repeat(inner) + g.bottomRight),
  ];
}
