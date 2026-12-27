// The terminal session: raw mode, keyboard protocols, bracketed paste, resize, and putting all of it
// back on stop, on exit, on a crash and on SIGTERM/SIGHUP.
import { constants } from "node:os";
import { StringDecoder } from "node:string_decoder";
import { KeyDecoder, type InputEvent } from "./keys.js";
import { PasteBurst } from "./paste.js";
import { parseOsc11 } from "./theme.js";

export type TtyInput = Pick<NodeJS.ReadStream, "on" | "off" | "resume" | "pause"> & { setRawMode?(on: boolean): unknown };
export type TtyOutput = Pick<NodeJS.WriteStream, "columns" | "rows" | "on" | "off"> & { write(s: string): unknown };
type ProcessHooks = Pick<NodeJS.Process, "pid" | "on" | "off" | "kill" | "exit">;

export interface TerminalOptions {
  input?: TtyInput;
  output?: TtyOutput;
  env?: Record<string, string | undefined>;
  platform?: string;
  /** How long a lone Esc waits for the rest of a sequence (ms). */
  escTimeout?: number;
  /** How long a bracketed paste may go without its end marker before it is delivered (ms). */
  pasteTimeout?: number;
  /** Max gap between keys of a paste burst (ms); 0 turns burst detection off. Default 8, 30 on Windows. */
  pasteInterval?: number;
  process?: ProcessHooks;
  now?: () => number;
}

/**
 * Keyboard modes turned on at start. Windows: win32-input-mode (`?9001`), which makes the console
 * send every key with its modifiers, Shift+Enter included, when Node reads it with VT input.
 * Elsewhere: kitty's disambiguate flag (`>1u`) and xterm modifyOtherKeys level 2.
 */
export function modes(platform: string): { enable: string; disable: string } {
  const keyboard = platform === "win32" ? ["\x1b[?9001h", "\x1b[?9001l"] : ["\x1b[>1u\x1b[>4;2m", "\x1b[<u\x1b[>4;0m"];
  return {
    enable: "\x1b[?2004h" + keyboard[0],
    // Also ends a frame cut short by a crash: closes synchronized output, turns auto-wrap back on,
    // resets style, shows the cursor.
    disable: "\x1b[?2026l\x1b[?7h\x1b[0m\x1b[?25h\x1b[?2004l" + keyboard[1],
  };
}

// SIGINT still arrives in raw mode from `kill -INT`; SIGBREAK is Ctrl+Break on Windows.
const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"];

export class Terminal {
  readonly input: TtyInput;
  readonly output: TtyOutput;
  private readonly platform: string;
  private readonly decoder: KeyDecoder;
  private readonly burst: PasteBurst | null;
  private readonly proc: ProcessHooks;
  private readonly now: () => number;
  private readonly escTimeout: number;
  private readonly pasteTimeout: number;
  private utf8 = new StringDecoder("utf8");
  private timer: ReturnType<typeof setTimeout> | undefined;
  private onEvent: (e: InputEvent) => void = () => {};
  private onResize: () => void = () => {};
  /** Who waits in escDecided(). */
  private deciding: (() => void)[] = [];
  private replies: ((data: string) => void)[] = [];
  private active = false;
  /** What replies to the keyboard query said: kitty flags, modifyOtherKeys level, and whether DA1 came after it. */
  private kb = { queried: false, kitty: false, modify: false, answered: false };

  constructor(opts: TerminalOptions = {}) {
    this.input = opts.input ?? process.stdin;
    this.output = opts.output ?? process.stdout;
    this.platform = opts.platform ?? process.platform;
    this.decoder = new KeyDecoder(this.platform);
    const interval = opts.pasteInterval ?? (this.platform === "win32" ? 30 : 8);
    this.burst = interval > 0 ? new PasteBurst(interval) : null;
    this.proc = opts.process ?? process;
    this.now = opts.now ?? Date.now;
    this.escTimeout = opts.escTimeout ?? 30;
    this.pasteTimeout = opts.pasteTimeout ?? 1000;
  }

  get columns(): number {
    return this.output.columns || 80;
  }
  get rows(): number {
    return this.output.rows || 24;
  }
  write(s: string): void {
    this.output.write(s);
  }

  start(onEvent: (e: InputEvent) => void, onResize: () => void = () => {}): void {
    if (this.active) return;
    this.active = true;
    this.onEvent = onEvent;
    this.onResize = onResize;
    this.input.setRawMode?.(true);
    this.input.on("data", this.onData);
    this.input.resume();
    this.output.on("resize", this.resized);
    this.proc.on("exit", this.restore);
    for (const s of SIGNALS) this.proc.on(s, this.signalled);
    this.write(modes(this.platform).enable);
  }

  /** Restore the terminal and stop reading; `start()` may be called again (e.g. around an external editor). */
  stop(): void {
    if (!this.active) return;
    this.restore();
    clearTimeout(this.timer);
    // Nobody waits for the rest of a sequence any more: a half one would stick to the first key after the next start().
    while (this.decoder.pending || this.decoder.inPaste) this.decoder.flush();
    this.input.off("data", this.onData);
    this.input.pause();
    this.output.off("resize", this.resized);
    this.proc.off("exit", this.restore);
    for (const s of SIGNALS) this.proc.off(s, this.signalled);
    this.active = false;
    this.decided();
  }

  /**
   * Resolves once an Esc that has been read has been handed out as a key, or as the start of the sequence it belongs to:
   * alone, it is one only after the timeout. At once when there is none.
   */
  escDecided(): Promise<void> {
    return this.active && this.decoder.pending ? new Promise((resolve) => this.deciding.push(resolve)) : Promise.resolve();
  }

  private decided(): void {
    for (const resolve of this.deciding.splice(0)) resolve();
  }

  /**
   * Light or dark background from an OSC 11 query. A DA1 query follows it: every terminal answers
   * DA1, so one that ignores OSC 11 is known at once instead of after the timeout. Skipped on conhost.
   */
  queryBackground(env: Record<string, string | undefined> = process.env, timeoutMs = 100): Promise<"dark" | "light" | undefined> {
    if (!this.active || (this.platform === "win32" && !env.WT_SESSION)) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      const done = (v: "dark" | "light" | undefined) => {
        clearTimeout(t);
        this.replies = this.replies.filter((f) => f !== listen);
        resolve(v);
      };
      const listen = (data: string) => {
        if (data.startsWith("\x1b]11;")) done(parseOsc11(data));
        else if (/^\x1b\[\?[\d;]*c$/.test(data)) done(undefined);
      };
      const t = setTimeout(() => done(undefined), timeoutMs);
      this.replies.push(listen);
      this.write("\x1b]11;?\x1b\\\x1b[c");
    });
  }

  /**
   * Whether the terminal tells Ctrl+Enter from Enter: "enhanced" once the input or a reply shows
   * win32-input-mode, kitty's protocol or modifyOtherKeys ≥ 2; "legacy" when the input on Windows
   * came as plain bytes, or the terminal answered the query (its DA1 came back) without either.
   */
  get keyboard(): "enhanced" | "legacy" | "unknown" {
    const p = this.decoder.protocol;
    if ((p && p !== "legacy") || this.kb.kitty || this.kb.modify) return "enhanced";
    if (p === "legacy" || this.kb.answered) return "legacy";
    return "unknown";
  }

  /** Ask which keyboard protocols took effect (kitty `CSI ? u`, xterm `CSI ? 4 m`), then DA1. Not on Windows. */
  queryKeyboard(): void {
    if (!this.active || this.platform === "win32" || this.kb.queried) return;
    this.kb.queried = true;
    this.write("\x1b[?u\x1b[?4m\x1b[c");
  }

  private reply(data: string): void {
    const kitty = /^\x1b\[\?(\d+)u$/.exec(data);
    if (kitty && +kitty[1] & 1) this.kb.kitty = true; // the disambiguate flag took
    const mok = /^\x1b\[>4;(\d+)m$/.exec(data);
    if (mok && +mok[1] >= 2) this.kb.modify = true;
    if (this.kb.queried && /^\x1b\[\?[\d;]*c$/.test(data)) this.kb.answered = true;
    for (const f of [...this.replies]) f(data);
  }

  private readonly restore = () => {
    this.output.write(modes(this.platform).disable);
    this.input.setRawMode?.(false);
  };

  private readonly signalled = (signal: NodeJS.Signals) => {
    this.stop();
    try {
      this.proc.kill(this.proc.pid, signal);
    } catch {
      this.proc.exit(128 + (constants.signals[signal] ?? 1)); // a signal this platform can't send
    }
  };

  private readonly resized = () => this.onResize();

  private readonly onData = (data: Buffer | string) => {
    const text = typeof data === "string" ? data : this.utf8.write(data);
    this.dispatch(this.decoder.feed(text));
  };

  private dispatch(events: InputEvent[]): void {
    clearTimeout(this.timer);
    const now = this.now();
    for (const e of this.burst ? this.burst.push(events, now) : events) {
      if (e.kind === "reply") this.reply(e.data);
      else this.onEvent(e);
    }
    if (!this.decoder.pending) this.decided();
    if (this.decoder.pending) this.timer = setTimeout(() => this.dispatch(this.decoder.flush()), this.escTimeout);
    else if (this.decoder.inPaste) this.timer = setTimeout(() => this.dispatch(this.decoder.flush()), this.pasteTimeout);
    else if (this.burst?.pending) this.timer = setTimeout(() => this.release(), this.burst.interval);
  }

  private release(): void {
    for (const e of this.burst?.flush(this.now()) ?? []) this.onEvent(e);
    if (this.burst?.pending) this.timer = setTimeout(() => this.release(), this.burst.interval);
  }
}
