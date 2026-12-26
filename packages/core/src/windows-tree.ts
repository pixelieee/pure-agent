// Which programs to run, and on which processes, to end a command with everything it started on Windows.
//
// `taskkill /T` follows the parent that Windows recorded for each process. In a bash of MSYS2 (Git for Windows) that
// chain breaks: when a script starts another program in its own place (`exec`, as `npm` does), the process that Windows
// knows as the parent is gone, and what runs below it is not found. MSYS2 keeps its own table, with parents and process
// groups that survive this, and with the Windows pid of each process. So taskkill ends what it finds, and what the
// table still has of the same tree is ended by its pid.

/** A program to run; its output is the answer to the step. */
export type Step = readonly [program: string, args: string[]];

/** A line of MSYS2's `ps -e`. All but `winpid` are its own numbers, not those of Windows. */
interface Row {
  pid: number;
  ppid: number;
  pgid: number;
  winpid: number;
}

/** Looks after the first kill. More than one only when new processes appear meanwhile. */
const MAX_LOOKS = 5;

/** "      PID    PPID    PGID     WINPID   TTY ...", each line with an optional state letter before it. */
const tableOf = (ps: string): Row[] =>
  ps.split("\n").flatMap((line) => {
    const m = /^\s*[A-Z]?\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), winpid: Number(m[4]) }] : [];
  });

/** The processes of one tree in MSYS2's table, by its own pids. */
class Members {
  private readonly pids = new Set<number>();
  /** Groups that a member leads. A group led by another process may hold processes that are not ours. */
  private readonly groups = new Set<number>();

  /** Add the rows for the Windows pids in `known`, and all below or in a group of a member. */
  grow(table: readonly Row[], known: ReadonlySet<number> = new Set()): void {
    for (let before = -1; before !== this.pids.size; ) {
      before = this.pids.size;
      for (const row of table) {
        if (!known.has(row.winpid) && !this.pids.has(row.ppid) && !this.groups.has(row.pgid)) continue;
        this.pids.add(row.pid);
        if (row.pid === row.pgid) this.groups.add(row.pgid);
      }
    }
  }

  has = (row: Row): boolean => this.pids.has(row.pid);
}

/**
 * End the process `root`, a child of this process (`self`), and everything it started: yields the programs to run and
 * takes their output. Returns whether `root` is ended. `ps` is MSYS2's; without it only taskkill is used. `alive` says
 * whether `root` still runs: once it has ended by itself, its pid may be another process's.
 */
export function* endWindowsTree(
  root: number,
  self: number,
  tools: { taskkill: string; ps?: string },
  alive: () => boolean,
): Generator<Step, boolean, string> {
  /** Runs taskkill, and returns the Windows pids it ended. */
  function* kill(winpids: number[]): Generator<Step, Set<number>, string> {
    const said = yield [tools.taskkill, [...winpids.flatMap((p) => ["/pid", String(p)]), "/T", "/F"]];
    // "SUCCESS: The process with PID 12 (child process of PID 34) has been terminated.", in the language of the system.
    // Each number is a process of the tree, but for the parent of its root.
    const pids = new Set([...said.matchAll(/\d+/g)].map((m) => Number(m[0])));
    pids.delete(self);
    return pids;
  }
  const { ps } = tools;
  const look: Step | undefined = ps ? [ps, ["-e"]] : undefined;

  // Before the kill: it takes away the processes that connect the others.
  let table = look ? tableOf(yield look) : [];
  if (!alive()) return true;
  let ended = yield* kill([root]);
  const rootEnded = ended.has(root);
  const members = new Members();
  for (let n = 0; look && n < MAX_LOOKS; n++) {
    members.grow(table, ended);
    table = tableOf(yield look);
    members.grow(table);
    const left = table.filter(members.has).map((row) => row.winpid);
    if (!left.length) break;
    ended = yield* kill(left);
  }
  return rootEnded;
}
