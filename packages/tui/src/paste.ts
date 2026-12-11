// Paste detection for terminals without bracketed paste (conhost, some SSH clients): typed keys arrive
// tens of milliseconds apart, pasted text arrives in one burst. Following Codex's composer, keys that
// type text and come within `interval` ms of each other are held; a run of `minChars` or more becomes
// one paste event, so a pasted newline inserts a line instead of submitting.
import type { InputEvent, Key } from "./keys.js";

/** What a key contributes to pasted text: its text, or the control character of Enter, Ctrl+J (Ctrl+Enter) and Tab. */
const pasted = (e: InputEvent): string | undefined => {
  if (e.kind !== "key") return undefined;
  if (e.text !== undefined) return e.text;
  const bare = !e.ctrl && !e.alt && !e.shift;
  if (e.name === "enter" && bare) return "\r";
  if (e.name === "j" && e.ctrl && !e.alt) return "\n";
  if (e.name === "enter" && e.ctrl && !e.alt && !e.shift) return "\n"; // a win32-input-mode record of LF
  return e.name === "tab" && bare ? "\t" : undefined;
};

export class PasteBurst {
  private held: Key[] = [];
  private last = -Infinity;
  constructor(
    readonly interval = 8,
    readonly minChars = 3,
  ) {}

  /** True while keys are held; call `flush()` once `interval` ms pass without input. */
  get pending(): boolean {
    return this.held.length > 0;
  }

  /** Events that arrived at `now` (ms); returns the events to deliver now, in order. */
  push(events: InputEvent[], now: number): InputEvent[] {
    const out: InputEvent[] = [];
    for (const e of events) {
      if (pasted(e) === undefined) {
        out.push(...this.release(), e);
        continue;
      }
      if (now - this.last > this.interval) out.push(...this.release());
      this.held.push(e as Key);
      this.last = now;
    }
    return out;
  }

  /** Deliver held keys if the burst is over at `now`. */
  flush(now: number): InputEvent[] {
    return now - this.last >= this.interval ? this.release() : [];
  }

  private release(): InputEvent[] {
    const held = this.held;
    this.held = [];
    if (held.length < this.minChars) return held;
    // The console turns a pasted CRLF into Enter followed by Ctrl+J (as a win32 record, Ctrl+Enter).
    return [{ kind: "paste", text: held.map(pasted).join("").replace(/\r\n?/g, "\n") }];
  }
}
