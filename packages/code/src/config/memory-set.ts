// The memory of where pure runs, for the commands, --rpc and the remember tool: reading it, adding a line, taking the last
// change back, and what the model keeps or suggests.
import { type MemoryFile, readMemory } from "./memory.js";
import { addSuggestion, dropSuggestion, modelText, readSuggestions, type Suggestion, suggestion, suggestionsProblem } from "./memory-suggestions.js";
import {
  addToMemory,
  type MemoryLine,
  memoryText,
  type RemovedLine,
  removeFromMemory,
  replaceInMemory,
  restoreToMemory,
  saidIn,
  writableFile,
} from "./memory-write.js";

/** A change of a memory file: a line that came, one that went, or one in the place of the other. */
export interface MemoryChange {
  added?: MemoryLine;
  removed?: RemovedLine;
}

export class Memory {
  private last?: MemoryChange;
  /** The last change that the model made by itself since pure started, with a number that no other has; none once it was taken back. */
  byModel?: MemoryChange & { n: number };
  private changes = 0;

  /** `home` is pure's folder, `cwd` where it runs; `off` says why the model gets no memory, if so. */
  constructor(
    private readonly home: string,
    private readonly cwd: string,
    readonly off?: string,
  ) {}

  /** The files as they are now. */
  read = (): MemoryFile[] => readMemory(this.home, this.cwd);

  /** Add what the user said, with today's date. Throws for the user when it can't be saved. */
  add(level: MemoryFile["level"], text: string): MemoryLine {
    const added = addToMemory(this.home, this.cwd, level, text);
    this.last = { added };
    return added;
  }

  /**
   * What the model keeps by itself: `text` as a new line, or in the place of the line that says `replaces`, or only that line
   * taken out. Whether it may is for the caller to know. Throws, with a message for the model, when it can't be.
   */
  keep(level: MemoryFile["level"], { text, replaces }: { text?: string; replaces?: string }): MemoryChange {
    const said = text === undefined ? undefined : modelText(text);
    const change =
      replaces === undefined
        ? { added: addToMemory(this.home, this.cwd, level, said ?? "") }
        : replaceInMemory(this.home, this.cwd, level, replaces, said);
    this.last = change;
    this.byModel = { n: ++this.changes, ...change };
    return change;
  }

  /** What the model suggested, and waits. */
  suggestions = (): Suggestion[] => readSuggestions(this.home, this.cwd);

  /** Why what waits can't be read, if so. */
  suggestionsProblem = (): string | undefined => suggestionsProblem(this.home, this.cwd);

  /** Put a suggestion of the model's in the list; nothing goes into memory. Throws, for the model, when it can't be. */
  suggest = (s: Omit<Suggestion, "id">): Suggestion => addSuggestion(this.home, this.cwd, s);

  /** Add a suggestion to memory, as it is or as the user changed it. It goes on waiting when it can't be saved. */
  accept(id: number, change: { level?: MemoryFile["level"]; text?: string } = {}): MemoryLine {
    const s = suggestion(this.home, this.cwd, id);
    const [level, text] = [change.level ?? s.level, change.text ?? s.text];
    if (saidIn(writableFile(this.home, this.cwd, level), memoryText(text))) {
      dropSuggestion(this.home, this.cwd, id);
      throw new Error(`memory says that already, so suggestion ${id} no longer waits`);
    }
    const line = this.add(level, text);
    try {
      dropSuggestion(this.home, this.cwd, id);
    } catch {
      // It is saved, which is what was asked for. It waits on, and /memory shows it.
    }
    return line;
  }

  drop = (id: number): Suggestion => dropSuggestion(this.home, this.cwd, id);

  /** Take a line out, and say where it was. Throws for the user when it is not there. */
  remove = (line: MemoryLine): RemovedLine => removeFromMemory(this.home, this.cwd, line);

  /** Put back what remove() took out. */
  restore = (line: RemovedLine): void => restoreToMemory(this.home, this.cwd, line);

  /** Take back the last change that this process made, and say which. `n`: only that one of the model's. Throws when there is none. */
  undo(n?: number): MemoryChange {
    const { last } = this;
    if (!last || (n !== undefined && (this.byModel?.n !== n || this.byModel.added !== last.added || this.byModel.removed !== last.removed)))
      throw new Error("nothing to take back: that goes for the last change of memory since pure started, once");
    if (last.added) this.remove(last.added);
    if (last.removed) this.restore(last.removed);
    this.last = this.byModel = undefined;
    return last;
  }
}
