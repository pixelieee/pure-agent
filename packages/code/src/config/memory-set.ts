// The memory of where pure runs, for the commands, --rpc and the remember tool: reading it, adding a line, taking a
// change back, and what the model keeps or suggests.
import { type MemoryFile, readMemory } from "./memory.js";
import { type MadeChange, type MemoryChange, MemoryChanges } from "./memory-changes.js";
import { isByModel, noteWriter } from "./memory-own.js";
import { addSuggestion, dropSuggestion, modelText, readSuggestions, type Suggestion, suggestion, suggestionsProblem } from "./memory-suggestions.js";
import {
  addToMemory,
  linesSaying,
  type MemoryLine,
  memoryText,
  type RemovedLine,
  removeFromMemory,
  replaceInMemory,
  restoreToMemory,
  saidIn,
  sayings,
  saysIt,
  writableFile,
} from "./memory-write.js";

export class Memory {
  private readonly changes: MemoryChanges;

  /** `home` is pure's folder, `cwd` where it runs; `off` says why the model gets no memory, if so. */
  constructor(
    private readonly home: string,
    private readonly cwd: string,
    readonly off?: string,
  ) {
    this.changes = new MemoryChanges(home, cwd);
  }

  /** The files as they are now. */
  read = (): MemoryFile[] => readMemory(this.home, this.cwd);

  /** Add what the user said, with today's date. Throws for the user when it can't be saved. */
  add(level: MemoryFile["level"], text: string): MemoryLine {
    this.isUsers(level, text);
    const added = addToMemory(this.home, this.cwd, level, text);
    noteWriter(this.home, this.cwd, added, false);
    this.changes.note({ added }, false);
    return added;
  }

  /** The user says this too: a line of the model's that says it is theirs from here on. */
  private isUsers(level: MemoryFile["level"], text: string): void {
    for (const line of linesSaying(this.home, this.cwd, level, memoryText(text))) noteWriter(this.home, this.cwd, line, false);
  }

  /** The changes that the model made by itself and that can still be taken back, the oldest first. */
  saved = (): MadeChange[] => this.changes.byModel();

  /**
   * What the model keeps by itself: `text` as a new line, or in the place of the line that says `replaces`, or only that line
   * taken out, if the model wrote that itself. Whether it may is for the caller to know. Throws, with a message for the model, when it can't be.
   */
  keep(level: MemoryFile["level"], { text, replaces }: { text?: string; replaces?: string }): MemoryChange {
    const said = text === undefined ? undefined : modelText(text, replaces);
    const change =
      replaces === undefined
        ? { added: addToMemory(this.home, this.cwd, level, said ?? "") }
        : replaceInMemory(this.home, this.cwd, level, replaces, said, (line) => isByModel(this.home, this.cwd, line));
    if ("removed" in change) noteWriter(this.home, this.cwd, change.removed, false);
    if (change.added) noteWriter(this.home, this.cwd, change.added, true);
    this.changes.note(change, true);
    return change;
  }

  /** What the model suggested, and waits. */
  suggestions = (): Suggestion[] => readSuggestions(this.home, this.cwd);

  /** Why what waits can't be read, if so. */
  suggestionsProblem = (): string | undefined => suggestionsProblem(this.home, this.cwd);

  /** Put a suggestion of the model's in the list, or in the place of `instead`; nothing goes into memory. Throws, for the model, when it can't be. */
  suggest = (s: Omit<Suggestion, "id">, instead?: Suggestion): Suggestion => addSuggestion(this.home, this.cwd, s, instead);

  /** Add a suggestion to memory, as it is or as the user changed it. It goes on waiting when it can't be saved. */
  accept(id: number, change: { level?: MemoryFile["level"]; text?: string } = {}): MemoryLine {
    const s = suggestion(this.home, this.cwd, id);
    const [level, text] = [change.level ?? s.level, change.text ?? s.text];
    if (saidIn(writableFile(this.home, this.cwd, level), memoryText(text))) {
      this.isUsers(level, text);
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

  /** The levels whose file says this, for the model to know what is left when it takes something back. */
  where = (said: string): MemoryFile["level"][] =>
    this.read().flatMap((f) => (sayings(said).some((s) => saysIt(this.home, this.cwd, f.level, s)) ? [f.level] : []));

  /** Take a line out, and say where it was. Throws for the user when it is not there. */
  remove(line: MemoryLine): RemovedLine {
    const removed = removeFromMemory(this.home, this.cwd, line);
    noteWriter(this.home, this.cwd, line, false);
    return removed;
  }

  /** Put back what remove() took out. */
  restore = (line: RemovedLine): void => restoreToMemory(this.home, this.cwd, line);

  /** Take back the last change made since pure started, or the model's own with the number `n`, and say which. Throws when it can't be (see MemoryChanges). */
  undo(n?: number): MemoryChange {
    const change = this.changes.undo(n);
    if (change.added) noteWriter(this.home, this.cwd, change.added, false);
    // Only the model's changes take a line out, and only one of its own.
    if (change.removed) noteWriter(this.home, this.cwd, change.removed, true);
    return change;
  }
}
