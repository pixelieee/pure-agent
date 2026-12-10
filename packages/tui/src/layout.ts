// Line helpers measured in cells: pad, wrap, two-sided rows and boxes. All are ANSI-aware.
import type { Glyphs } from "./glyphs.js";
import { stringWidth, tokens, truncate } from "./width.js";

const SGR = /^\x1b\[[0-9;:]*m$/;
const RESET = /^\x1b\[0?m$/;

/** Pad with spaces to exactly `width` cells, cutting with an ellipsis if longer. */
export function fit(line: string, width: number): string {
  const s = truncate(line, width);
  return s + " ".repeat(Math.max(0, width - stringWidth(s)));
}

/**
 * Break a line into rows of at most `width` cells, never inside a grapheme cluster. Styles carry
 * over: each row that ends inside a style is reset, and the next row opens it again.
 */
export function wrap(line: string, width: number): string[] {
  const rows: string[] = [];
  let open: string[] = [];
  let row = "";
  let w = 0;
  for (const t of tokens(line)) {
    if (t.esc) {
      row += t.text;
      if (RESET.test(t.text)) open = [];
      else if (SGR.test(t.text)) open.push(t.text);
      continue;
    }
    if (w + t.width > width && w > 0) {
      rows.push(open.length ? row + "\x1b[0m" : row);
      row = open.join("");
      w = 0;
    }
    row += t.text;
    w += t.width;
  }
  rows.push(row);
  return rows;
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
