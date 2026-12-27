// The memory of where pure runs, for the commands and --rpc: reading it, adding a line, and taking the last one back.
import { type MemoryFile, readMemory } from "./memory.js";
import { addToMemory, type MemoryLine, removeFromMemory } from "./memory-write.js";

export class Memory {
  private last?: MemoryLine;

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
    this.last = addToMemory(this.home, this.cwd, level, text);
    return this.last;
  }

  /** Take a line out. Throws for the user when it is not there. */
  remove(line: MemoryLine): void {
    removeFromMemory(this.home, this.cwd, line);
  }

  /** Take the last line out that this process added, and say which. Throws when there is none. */
  undo(): MemoryLine {
    const line = this.last;
    if (!line) throw new Error("nothing to take back: that goes for the last line remembered since pure started, once");
    this.remove(line);
    this.last = undefined;
    return line;
  }
}
