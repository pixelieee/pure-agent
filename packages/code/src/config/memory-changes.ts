// The changes of memory since pure started, the user's and the model's, and how one is taken back.
import { noteWriter } from "./memory-own.js";
import { hasLine, type MemoryLine, type RemovedLine, removeFromMemory, restoreToMemory, saysIt, swapInMemory, textIn } from "./memory-write.js";

/** A change of a memory file: a line that came, one that went, or one in the place of the other. */
export interface MemoryChange {
  added?: MemoryLine;
  removed?: RemovedLine;
}

/** A change since pure started, with a number that no other one has. */
export interface MadeChange extends MemoryChange {
  n: number;
}

/** As many are known. */
const MAX_CHANGES = 50;

const same = (a: MemoryLine | undefined, b: MemoryLine) => a?.level === b.level && a.line === b.line;

export class MemoryChanges {
  /** The oldest first. */
  private made: (MadeChange & { byModel: boolean })[] = [];
  private count = 0;

  /** `home` is pure's folder, `cwd` where it runs. */
  constructor(
    private readonly home: string,
    private readonly cwd: string,
  ) {}

  note(change: MemoryChange, byModel: boolean): void {
    this.made = [...this.made, { ...change, n: ++this.count, byModel }].slice(-MAX_CHANGES);
  }

  /** Whether what a change did still stands: no later one was about the same line, and nobody changed the file so by hand. */
  private stands(change: MadeChange): boolean {
    const line = change.added ?? change.removed!;
    if (this.made.some((c) => c.n > change.n && (same(c.added, line) || same(c.removed, line)))) return false;
    return change.added ? hasLine(this.home, this.cwd, line) : !saysIt(this.home, this.cwd, line.level, textIn(line.line));
  }

  /** Those that the model made by itself and that can be taken back, the oldest first. */
  byModel = (): MadeChange[] => this.made.filter((c) => c.byModel && this.stands(c)).map(({ byModel: _, ...change }) => change);

  /**
   * Take back the last change, or the model's own with the number `n`, and say which it was. Throws when there is none, or
   * when it no longer stands; the last one is then forgotten, so that the one before it can be taken back.
   */
  undo(n?: number): MemoryChange {
    const change = n === undefined ? this.made.at(-1) : this.made.find((c) => c.n === n && c.byModel);
    if (!change) throw new Error("nothing to take back: that goes for changes of memory since pure started, each once");
    const { added, removed } = change;
    const gone = () => {
      this.made = this.made.filter((c) => c !== change);
    };
    if (!this.stands(change)) {
      if (n !== undefined) throw new Error("nothing to take back: that line was changed again since then");
      gone();
      throw new Error(
        `"${textIn((added ?? removed)!.line)}" was changed again since then, so that stays; the next undo goes to the change before it`,
      );
    }
    if (added && removed && added.level === removed.level) {
      const restored = swapInMemory(this.home, this.cwd, added, removed);
      noteWriter(this.home, this.cwd, added, false);
      if (restored) noteWriter(this.home, this.cwd, removed, true);
    } else {
      if (added) {
        removeFromMemory(this.home, this.cwd, added);
        noteWriter(this.home, this.cwd, added, false);
      }
      // When memory says it again already, that line stays as it is, and whose it is.
      if (removed && !saysIt(this.home, this.cwd, removed.level, textIn(removed.line))) {
        restoreToMemory(this.home, this.cwd, removed);
        noteWriter(this.home, this.cwd, removed, true); // only the model's changes take a line out, and only one of its own
      }
    }
    gone();
    return { ...(added ? { added } : {}), ...(removed ? { removed } : {}) };
  }
}
