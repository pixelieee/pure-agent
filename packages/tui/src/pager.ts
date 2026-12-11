// A full-screen, scrollable view of rows, drawn on the terminal's alternate screen. The inline transcript
// keeps finished output in the terminal's own scrollback, where it cannot be folded or unfolded again; the
// pager shows it expanded instead, and closing it brings back the screen exactly as it was.
import type { Key } from "./keys.js";
import { wrap } from "./layout.js";
import type { Look } from "./blocks.js";
import { stringWidth, truncate } from "./width.js";

export interface PagerOptions {
  look: Look;
  /** The rows to show, at a width; called again when the width changes. */
  rows(width: number): string[];
  /** The title on the top row. */
  title: string;
  /** Changes when there are new rows (the rows are drawn again only then, or on a new width). */
  version?: () => number;
}

/** Enter and leave the alternate screen: the cursor hidden, and the mouse wheel sent as ↑ ↓ (alternate scroll, 1007). */
export const ALT_SCREEN = { enter: "\x1b[?1049h\x1b[?1007h\x1b[?25l\x1b[H\x1b[2J", leave: "\x1b[?1007l\x1b[?1049l" };

const KEYS = ["↑↓ scroll · pgup pgdn page · home end · ctrl+o or esc back", "↑↓ pgup pgdn · ctrl+o or esc back", "esc back"];

export class Pager {
  /** First row shown. Starts at the end: the latest output is what one usually wants. */
  private top = Number.POSITIVE_INFINITY;
  private lines: string[] = [];
  private width = -1;
  private version = -1;

  constructor(private readonly o: PagerOptions) {}

  /** A key: scroll, or "close" (Ctrl+O, Esc, q). Keys it does not know are ignored. */
  key(k: Key, height: number): "close" | undefined {
    const page = Math.max(1, this.body(height) - 1);
    if ((k.ctrl && k.name === "o") || k.name === "escape" || (!k.ctrl && !k.alt && k.name === "q")) return "close";
    if (k.ctrl || k.alt) return;
    const by: Record<string, number> = { up: -1, k: -1, down: 1, j: 1, pageup: -page, b: -page, pagedown: page, space: page };
    if (k.name in by) this.top = this.clamp(this.at(height) + by[k.name], height);
    else if (k.name === "end" || (k.name === "g" && k.shift)) this.top = Number.POSITIVE_INFINITY;
    else if (k.name === "home" || k.name === "g") this.top = 0;
    return;
  }

  /** The whole screen, one string per row: title, the rows in view, then a key line. */
  render(width: number, height: number): string[] {
    const { theme: t } = this.o.look;
    const version = this.o.version?.() ?? 0;
    if (width !== this.width || version !== this.version) {
      // At the end, stay at the end as rows arrive.
      const atEnd = this.width < 0 || this.at(height) >= this.lines.length - this.body(height);
      this.width = width;
      this.version = version;
      this.lines = this.o.rows(width).flatMap((l) => wrap(l, width));
      if (atEnd) this.top = Number.POSITIVE_INFINITY;
    }
    const body = this.body(height);
    const top = this.at(height);
    const shown = this.lines.slice(top, top + body);
    while (shown.length < body) shown.push("");
    const end = Math.min(this.lines.length, top + body);
    const where = this.lines.length > body ? `${top + 1}–${end} of ${this.lines.length}` : "";
    // The longest key line that fits beside the position.
    const keys = KEYS.find((k) => stringWidth(k) + stringWidth(where) + 2 <= width) ?? KEYS.at(-1)!;
    const gap = Math.max(1, width - stringWidth(keys) - stringWidth(where));
    return [
      truncate(t.bold(this.o.title), width),
      t.fg("muted", "─".repeat(width)),
      ...shown,
      t.fg("muted", "─".repeat(width)),
      truncate(t.fg("muted", `${keys}${" ".repeat(gap)}${where}`), width),
    ];
  }

  private body(height: number): number {
    return Math.max(1, height - 4);
  }

  private at(height: number): number {
    return this.clamp(this.top, height);
  }

  private clamp(top: number, height: number): number {
    return Math.max(0, Math.min(top, this.lines.length - this.body(height)));
  }
}
