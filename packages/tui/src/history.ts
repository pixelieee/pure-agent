// Prompt history: Up/Down walk it from the newest entry, keeping the draft that was being typed.
// The file form is JSON lines, one string per submitted prompt, appended as prompts are sent.
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";

export class History {
  private entries: string[];
  /** Position while walking; `entries.length` is the draft. */
  private index: number;
  private draft = "";

  constructor(
    entries: string[] = [],
    readonly max = 1000,
  ) {
    this.entries = entries.slice(-max);
    this.index = this.entries.length;
  }

  get size(): number {
    return this.entries.length;
  }

  /** Add a submitted prompt (a repeat of the newest entry is skipped) and stop walking. */
  push(text: string): void {
    if (text.trim() && this.entries.at(-1) !== text) this.entries.push(text);
    this.entries.splice(0, this.entries.length - this.max);
    this.reset();
  }

  /** Stop walking; the next `prev()` starts from the newest entry again. */
  reset(): void {
    this.index = this.entries.length;
    this.draft = "";
  }

  /** The entry before the current one, or undefined at the oldest. `current` is kept as the draft. */
  prev(current: string): string | undefined {
    if (this.index === 0) return undefined;
    if (this.index === this.entries.length) this.draft = current;
    return this.entries[--this.index];
  }

  /** The entry after the current one, the draft after the newest, or undefined when not walking. */
  next(): string | undefined {
    if (this.index >= this.entries.length) return undefined;
    this.index++;
    return this.index === this.entries.length ? this.draft : this.entries[this.index];
  }
}

/** Entries of a history file; a missing or unreadable file, or a bad line, gives nothing. */
export function loadHistory(file: string, max = 1000): string[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const line of text.split("\n")) {
    try {
      const v: unknown = line ? JSON.parse(line) : undefined;
      if (typeof v === "string") out.push(v);
    } catch {
      // a line cut short by a crash
    }
  }
  return out.slice(-max);
}

/** Append one entry to a history file, creating its directory. Errors are swallowed: history is best effort. */
export function appendHistory(file: string, text: string): void {
  try {
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, JSON.stringify(text) + "\n", { mode: 0o600 });
  } catch {
    // read-only home, full disk
  }
}
