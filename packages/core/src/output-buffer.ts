// What a command prints, kept within a size however long it goes on: its start and its end.
import { count } from "./tools/util.js";

/** Collects text; what is over the size it was made with is left out of the middle, in whole chunks. */
export class OutputBuffer {
  /** Characters added so far. */
  length = 0;
  private start = "";
  /** The end, as two blocks: when the newer one is full, the older one is left out and the newer takes its place. */
  private older = "";
  private newer = "";
  private readonly block: number;

  /** Keeps the first and the last `max / 2` characters at least, and about `1.5 * max` in all at most. */
  constructor(max: number) {
    this.block = max / 2;
  }

  add(text: string): void {
    this.length += text.length;
    if (this.start.length < this.block) {
      this.start += text;
      return;
    }
    if (this.newer.length >= this.block) {
      this.older = this.newer;
      this.newer = "";
    }
    this.newer += text;
  }

  /** The text, with a line in the middle that says how much was left out, if any was. */
  toString(): string {
    const end = this.older + this.newer;
    const omitted = this.length - this.start.length - end.length;
    return omitted ? `${this.start}\n\n... [${count(omitted, "character")} omitted] ...\n\n${end}` : this.start + end;
  }
}
