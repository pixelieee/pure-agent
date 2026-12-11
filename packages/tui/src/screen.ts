// The differential renderer for inline mode. Finished output is committed once into the terminal's
// own scrollback, so native scrolling, search and copy work; only the live region at the bottom is
// redrawn, and of that only the rows that changed. Every frame is one write, wrapped in synchronized
// output (DEC 2026) where the terminal has it. No row is ever written into the last column, and
// auto-wrap is off while a frame is drawn: when the terminal counts a character wider than we do
// (conhost draws 👍🏽 as two emoji), the row is clipped instead of wrapping and shifting the region.
import { wrap } from "./layout.js";
import { stringWidth, truncate } from "./width.js";

export interface Cursor {
  row: number;
  col: number;
}
export interface ScreenOptions {
  write(s: string): void;
  columns(): number;
  rows(): number;
  /** Wrap frames in `CSI ? 2026 h/l`; see `detectSyncOutput`. */
  sync?: boolean;
  /** How long a new size must hold still before the live region is drawn again (ms, default 100). */
  resizeDelay?: number;
}

/** Synchronized output everywhere except conhost and the Linux console, which lack it. */
export function detectSyncOutput(env: Record<string, string | undefined>, platform: string): boolean {
  if (platform === "win32") return !!(env.WT_SESSION || env.TERM_PROGRAM);
  return env.TERM !== "linux" && env.TERM !== "dumb";
}

const finish = (line: string) => (line.includes("\x1b") ? line + "\x1b[0m" : line) + "\x1b[K";

/**
 * Drop trailing spaces that paint no background: the erase after each row clears them anyway, and
 * conhost trims them when it reflows on resize while xterm.js keeps them, so leaving them out keeps
 * the row count after a reflow the same everywhere.
 */
const bare = (line: string) => (paintsBackground(line) ? line : line.replace(/ +((?:\x1b\[[\d;]*m)*)$/, "$1"));

function paintsBackground(line: string): boolean {
  for (const [, params] of line.matchAll(/\x1b\[([\d;]*)m/g)) {
    const p = params.split(";").map(Number);
    for (let i = 0; i < p.length; i++) {
      if (p[i] === 38) i += p[i + 1] === 5 ? 2 : 4;
      else if (p[i] === 48 || (p[i] >= 40 && p[i] <= 47) || (p[i] >= 100 && p[i] <= 107)) return true;
    }
  }
  return false;
}

export class Screen {
  /** Live rows as last drawn. */
  private drawn: string[] = [];
  /** Live rows as last asked for, before fitting. */
  private last: { lines: string[]; cursor?: Cursor } = { lines: [] };
  /** Lines to commit at the next frame. */
  private queue: string[] = [];
  /** Rows of the live region that exist on screen (rows below the last one were never written). */
  private height = 0;
  /** Terminal cursor, relative to the top-left of the live region. */
  private row = 0;
  private col = 0;
  /** Size the live region was drawn at, and a new size waiting to hold still. */
  private size = "";
  private settling = "";
  private settled = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private cursorShown = false;

  constructor(private readonly opts: ScreenOptions) {}

  /** Draw the live region. Only rows that differ from the previous frame are written. */
  render(lines: string[], cursor?: Cursor): void {
    this.last = { lines, cursor };
    this.frame();
  }

  /**
   * Print lines above the live region, once and for good. Lines wider than the terminal are
   * wrapped, never cut. The live region is drawn again below them, in the same write: at once, or
   * (`draw` false) with the next `render()`, so what moved from the live region into the
   * scrollback never shows in both places.
   */
  commit(lines: string[], draw = true): void {
    this.queue.push(...lines);
    if (draw) this.frame();
  }

  /** Clear the live region and draw it again in full (Ctrl+L). */
  redraw(): void {
    this.flush(this.moveTo(0) + "\r\x1b[J");
    this.reset();
    this.frame();
  }

  /** Leave the live region on screen and put the cursor on a fresh row below it. */
  stop(): void {
    clearTimeout(this.timer);
    this.flush(this.moveTo(Math.max(0, this.height - 1)) + "\r\n\x1b[0m\x1b[?25h");
    this.reset();
    this.height = 0;
    this.cursorShown = false;
  }

  private max(): number {
    return Math.max(1, this.opts.columns() - 1);
  }

  private reset(): void {
    this.drawn = [];
    this.height = 1;
    this.row = this.col = 0;
  }

  private frame(): void {
    const { lines, cursor } = this.last;
    const cols = this.opts.columns();
    const size = `${cols}x${this.opts.rows()}`;
    let out = "";
    if (this.size && size !== this.size) {
      // While a window is dragged the size changes many times; draw once it holds still.
      if (this.settling !== size) {
        this.settling = size;
        this.settled = false;
        clearTimeout(this.timer);
        this.timer = setTimeout(() => ((this.settled = true), this.frame()), this.opts.resizeDelay ?? 100);
      }
      if (!this.settled) return;
      out = this.rewind(cols);
    }
    this.size = size;
    this.settling = "";
    const max = this.max();
    if (this.queue.length) {
      out += this.moveTo(0) + "\r";
      for (const l of this.queue.flatMap((l) => wrap(l, max))) out += finish(l) + "\r\n";
      out += "\x1b[J";
      this.queue = [];
      this.reset();
    }
    const skip = Math.max(0, lines.length - this.opts.rows());
    const next = lines.slice(skip).map((l) => bare(truncate(l, max)));
    for (let j = 0; j < next.length; j++) {
      if (j < this.drawn.length && this.drawn[j] === next[j]) continue;
      out += this.moveTo(j) + "\r" + finish(next[j]);
      this.col = Math.min(stringWidth(next[j]), max);
    }
    if (next.length < this.drawn.length) {
      out += this.moveTo(next.length) + "\r\x1b[J";
      this.col = 0;
      this.height = Math.max(1, next.length);
    }
    this.drawn = next;
    if (cursor && next.length) {
      const row = Math.max(0, Math.min(cursor.row - skip, next.length - 1));
      const col = Math.max(0, Math.min(cursor.col, max));
      if (row !== this.row || col !== this.col || out) out += this.moveTo(row) + "\r" + (col ? `\x1b[${col}C` : "");
      this.col = col;
    }
    if (!out && !!cursor === this.cursorShown) return;
    this.cursorShown = !!cursor;
    this.flush("\x1b[?25l" + out + (cursor ? "\x1b[?25h" : ""));
  }

  /**
   * After a resize, go back to the top of the live region and clear it; committed rows above are
   * left alone. Terminals reflow rows that no longer fit, so each old row above the cursor may now
   * take several rows.
   */
  private rewind(cols: number): string {
    let up = Math.floor(this.col / cols);
    for (let j = 0; j < this.row; j++) up += Math.max(1, Math.ceil(stringWidth(this.drawn[j] ?? "") / cols));
    this.reset();
    return (up ? `\x1b[${up}A` : "") + "\r\x1b[J";
  }

  /** Move the cursor to row `j` of the live region, creating rows below the region as needed. */
  private moveTo(j: number): string {
    let out = "";
    if (this.height === 0) this.height = 1;
    const last = this.height - 1;
    const reach = Math.min(j, last);
    if (reach < this.row) out += `\x1b[${this.row - reach}A`;
    else if (reach > this.row) out += `\x1b[${reach - this.row}B`;
    if (j > last) out += "\r\n".repeat(j - last);
    if (j > last || reach !== this.row) this.col = 0;
    this.row = j;
    this.height = Math.max(this.height, j + 1);
    return out;
  }

  private flush(s: string): void {
    const frame = `\x1b[?7l${s}\x1b[?7h`;
    this.opts.write(this.opts.sync ? `\x1b[?2026h${frame}\x1b[?2026l` : frame);
  }
}
