// Motion: one frame scheduler for everything that moves, and the smooth reveal of streamed text.
// Redraws are coalesced into frames at most every `interval` ms, and only while something moves; a
// model's text arrives in bursts (deltas 0 ms apart, then a 76–150 ms gap) and is revealed at a
// steady, adaptive rate instead, so it flows rather than jumps.
import { appendFileSync } from "node:fs";
import { nearest256, TOKENS, type Theme } from "./theme.js";
import { graphemes } from "./width.js";

export interface FramesOptions {
  /** Draw one frame. */
  draw(): void;
  /** Ms until something needs drawing again (a spinner, a reveal, a clock); Infinity when nothing moves. */
  next(): number;
  /** Shortest time between two frames (ms, default 16). */
  interval?: number;
  now?: () => number;
  /** Called after each frame with how long it took to draw (ms). */
  measured?(ms: number): void;
}

export class Frames {
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** When the scheduled frame is due; Infinity when none is. */
  private due = Infinity;
  private last = -Infinity;
  private stopped = false;
  private readonly interval: number;
  private readonly now: () => number;

  constructor(private readonly o: FramesOptions) {
    this.interval = o.interval ?? 16;
    this.now = o.now ?? (() => performance.now());
  }

  /** Something changed: draw it in the next frame (at once when the last frame is old enough). */
  request(): void {
    this.schedule(Math.max(this.now(), this.last + this.interval));
  }

  /** Draw now, whatever the last frame was (a key the user is waiting to see). */
  flush(): void {
    if (!this.stopped) this.frame();
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.timer);
    this.due = Infinity;
  }

  /** True while a frame is scheduled (tests). */
  get pending(): boolean {
    return this.due !== Infinity;
  }

  private schedule(at: number): void {
    if (this.stopped || at >= this.due) return;
    clearTimeout(this.timer);
    this.due = at;
    this.timer = setTimeout(() => this.frame(), Math.max(0, at - this.now()));
  }

  private frame(): void {
    clearTimeout(this.timer);
    this.due = Infinity;
    const start = this.now();
    this.last = start;
    this.o.draw();
    this.o.measured?.(this.now() - start);
    const next = this.o.next();
    if (Number.isFinite(next)) this.schedule(start + Math.max(this.interval, next));
  }
}

/**
 * Streamed text waiting to be shown. Each new delta gives the whole backlog `drain` ms to show;
 * each frame takes its share of that, and never fewer than `min` graphemes per 16 ms. A burst
 * spreads into a steady flow, and a growing backlog speeds up instead of lagging further behind.
 */
export class Reveal {
  private backlog = "";
  private carry = 0;
  /** Ms left to show the backlog in. */
  private left = 0;
  constructor(
    private readonly drain = 250,
    private readonly min = 2,
  ) {}

  get pending(): boolean {
    return this.backlog !== "";
  }

  push(text: string): void {
    this.backlog += text;
    this.left = this.drain;
  }

  /** The text to show after `dt` ms. */
  take(dt: number): string {
    if (!this.backlog) return ((this.carry = 0), "");
    const units = graphemes(this.backlog);
    const step = Math.min(Math.max(dt, 0), 100);
    const share = step >= this.left ? units.length : (units.length * step) / this.left;
    this.left = Math.max(0, this.left - step);
    const want = this.carry + Math.max(share, (this.min * step) / 16);
    const n = Math.min(units.length, Math.floor(want));
    this.carry = n === units.length ? 0 : want - n;
    const out = units.slice(0, n).join("");
    this.backlog = this.backlog.slice(out.length);
    return out;
  }

  /** Everything left, at once (the stream ended, a tool started, the user interrupted). */
  flush(): string {
    const out = this.backlog;
    this.backlog = "";
    this.carry = 0;
    return out;
  }
}

/**
 * `PURE_DEBUG_FRAMES=1`: frame times, bytes written and named moments (submit, first event, first
 * visible text) as tab-separated lines in a file, with a summary at the end.
 */
export class FrameLog {
  private lines: string[] = [];
  private times: number[] = [];
  private readonly t0 = performance.now();
  constructor(readonly path: string) {}

  /** One frame: draw time, bytes written, live rows, graphemes of text revealed. */
  frame(ms: number, bytes: number, rows: number, revealed = 0): void {
    this.times.push(ms);
    this.add(`frame\t${ms.toFixed(3)}\t${bytes}\t${rows}\t${revealed}`);
  }

  mark(name: string): void {
    this.add(`mark\t${name}`);
  }

  close(): void {
    const t = [...this.times].sort((a, b) => a - b);
    const q = (p: number) => (t.length ? t[Math.min(t.length - 1, Math.floor(p * t.length))].toFixed(3) : "-");
    this.add(`summary\tframes=${t.length}\tp50=${q(0.5)}\tp95=${q(0.95)}\tmax=${q(1)}`);
    this.write();
  }

  private add(line: string): void {
    this.lines.push(`${(performance.now() - this.t0).toFixed(1)}\t${line}`);
    if (this.lines.length >= 200) this.write();
  }

  private write(): void {
    if (!this.lines.length) return;
    try {
      appendFileSync(this.path, this.lines.join("\n") + "\n");
    } catch {
      // A debug log must never break the session.
    }
    this.lines = [];
  }
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const hex = (c: number[]) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");

/**
 * Text with a highlight sweeping left to right once every `period` ms: each grapheme takes one of
 * four tints between the muted colour and the strongest foreground, by its distance from the band.
 * Truecolor, or the nearest greys in 256 colours; with fewer colours (or the `ansi` theme) the text
 * comes back as it is.
 */
export function shimmer(text: string, ms: number, theme: Theme, period = 1400): string {
  const name = theme.name;
  if (theme.level < 2 || (name !== "dark" && name !== "light")) return text;
  const [lo, hi] = [rgb(TOKENS.muted[name]), rgb(TOKENS.strong[name])];
  const units = graphemes(text);
  const w = 3;
  const at = ((((ms % period) + period) % period) / period) * (units.length + 2 * w) - w;
  let out = "";
  let last = "";
  units.forEach((g, i) => {
    const k = Math.round(Math.max(0, 1 - Math.abs(i - at) / w) * 3) / 3;
    const c = lo.map((v, j) => Math.round(v + (hi[j] - v) * k));
    const code = theme.level === 3 ? `38;2;${c.join(";")}` : `38;5;${nearest256(hex(c))}`;
    if (code !== last) (out += `\x1b[${code}m`), (last = code);
    out += g;
  });
  return out + "\x1b[39m";
}
