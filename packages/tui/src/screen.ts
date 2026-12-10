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
}

/** Synchronized output everywhere except conhost and the Linux console, which lack it. */
export function detectSyncOutput(env: Record<string, string | undefined>, platform: string): boolean {
  if (platform === "win32") return !!(env.WT_SESSION || env.TERM_PROGRAM);
  return env.TERM !== "linux" && env.TERM !== "dumb";
}

const finish = (line: string) => (line.includes("\x1b") ? line + "\x1b[0m" : line) + "\x1b[K";

/** Committed lines kept for repainting the screen after a resize. */
const TAIL = 500;

export class Screen {
  /** Live rows as last drawn. */
  private drawn: string[] = [];
  /** Live rows as last asked for, before fitting. */
  private last: { lines: string[]; cursor?: Cursor } = { lines: [] };
  /** Recent committed lines, unwrapped. */
  private tail: string[] = [];
  /** Rows of the live region that exist on screen (rows below the last one were never written). */
  private height = 0;
  /** Terminal cursor, relative to the top-left of the live region. */
  private row = 0;
  private col = 0;
  private size = "";
  private cursorShown = false;

  constructor(private readonly opts: ScreenOptions) {}

  /** Draw the live region. Only rows that differ from the previous frame are written. */
  render(lines: string[], cursor?: Cursor): void {
    this.last = { lines, cursor };
    this.frame("");
  }

  /**
   * Print lines above the live region, once and for good. Lines wider than the terminal are
   * wrapped, never cut. The live region is drawn again below them, in the same write.
   */
  commit(lines: string[]): void {
    this.tail.push(...lines);
    this.tail.splice(0, this.tail.length - TAIL);
    let out = this.moveTo(0) + "\r";
    for (const l of lines.flatMap((l) => wrap(l, this.max()))) out += finish(l) + "\r\n";
    this.reset();
    this.frame(out + "\x1b[J");
  }

  /** Clear the screen and draw the recent transcript and the live region again (Ctrl+L). */
  redraw(): void {
    this.frame(this.repaint());
  }

  /** Leave the live region on screen and put the cursor on a fresh row below it. */
  stop(): void {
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

  private frame(prefix: string): void {
    const { lines, cursor } = this.last;
    const size = `${this.opts.columns()}x${this.opts.rows()}`;
    // After a resize the terminal may have reflowed the old rows (Windows Terminal, conhost, VTE and
    // xterm.js do, each moving the cursor its own way), so the live region can't be found again.
    let out = this.size && size !== this.size ? this.repaint() : prefix;
    this.size = size;
    const max = this.max();
    const skip = Math.max(0, lines.length - this.opts.rows());
    const next = lines.slice(skip).map((l) => truncate(l, max));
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
   * Clear the visible screen (scrollback stays) and print the newest committed rows that fit above
   * the live region, wrapped to the current width; the live region is then drawn from scratch.
   */
  private repaint(): string {
    const room = Math.max(0, this.opts.rows() - this.last.lines.length);
    const rows = room ? this.tail.flatMap((l) => wrap(l, this.max())).slice(-room) : [];
    this.reset();
    return "\x1b[H\x1b[J" + rows.map((l) => finish(l) + "\r\n").join("");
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
