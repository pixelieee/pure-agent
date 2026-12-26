// Which programs to run, and on which processes, to end a command with everything it started on Windows.
//
// `taskkill /T` follows the parent that Windows recorded for each process. In a bash of MSYS2 (Git for Windows) that
// chain breaks: when a script starts another program in its own place (`exec`, as `npm` does), the process that Windows
// knows as the parent is gone, and what runs below it is not found. MSYS2 keeps its own table, with parents and process
// groups that survive this, and with the Windows pid of each process. So taskkill ends what it finds, and what the
// table still has of the same tree is ended by its pid.

/** A program to run; its output is the answer to the step, and "" when it gave none. It may take `ms` at most. */
export interface Step {
  kind: "look" | "kill";
  program: string;
  args: string[];
  ms: number;
}

/** A line of MSYS2's `ps -e`. All but `winpid` are its own numbers, not those of Windows. */
interface Row {
  pid: number;
  ppid: number;
  pgid: number;
  winpid: number;
  /** When it started, as `ps` writes it. */
  start: string;
}

/** Looks after the first kill. More than one only when new processes appear meanwhile. */
const MAX_LOOKS = 5;
/** The first look delays the kill, so it is short; a program that runs on is worse than one that is missed. */
const FIRST_LOOK_MS = 3_000;
/** Only for one that hangs: on a busy machine taskkill can take many seconds, and one that is stopped leaves part of the tree. */
const HELPER_MS = 30_000;
/** Processes for one taskkill: the length of a command line is limited. */
const AT_ONCE = 200;

/** "      PID    PPID    PGID     WINPID   TTY         UID    STIME COMMAND", each line with an optional state letter before it. */
const tableOf = (ps: string): Row[] =>
  ps.split("\n").flatMap((line) => {
    const m = /^\s*[A-Z]?\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\S+\s+\d+\s+(\d\S*|\S+\s+\d+)\s/.exec(line);
    return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]), winpid: Number(m[4]), start: m[5]! }] : [];
  });

/**
 * The processes of one tree in MSYS2's table, by its own pids, each with its start: a pid with another start is another
 * process's by now. The Windows pid does not tell that, as a program started with `exec` gets a new one.
 */
class Members {
  private readonly pids = new Map<number, string>();
  /** Groups that a member leads. A group led by another process may hold processes that are not ours. */
  private readonly groups = new Set<number>();

  /** Add the rows for the Windows pids in `known`, and all below or in a group of a member. */
  grow(table: readonly Row[], known: ReadonlySet<number> = new Set()): void {
    for (const { pid, start } of table) {
      if (!this.pids.has(pid) || this.pids.get(pid) === start) continue;
      this.pids.delete(pid);
      this.groups.delete(pid);
    }
    for (let before = -1; before !== this.pids.size; ) {
      before = this.pids.size;
      for (const row of table) {
        if (!known.has(row.winpid) && !this.pids.has(row.ppid) && !this.groups.has(row.pgid)) continue;
        this.pids.set(row.pid, row.start);
        if (row.pid === row.pgid) this.groups.add(row.pgid);
      }
    }
  }

  has = (row: Row): boolean => this.pids.has(row.pid);
}

/** What endWindowsTree() uses of its caller. */
export interface WindowsTree {
  taskkill: string;
  /** MSYS2's `ps`; without it only taskkill is used. */
  ps?: string;
  /** Whether the root still runs: once it has ended by itself, its pid may be another process's. */
  alive(): boolean;
  /** Called as soon as taskkill could not end the root. */
  notEnded(): void;
}

/** End the process `root` and everything it started: yields the programs to run, and takes their output. */
export function* endWindowsTree(root: number, { taskkill, ps, alive, notEnded }: WindowsTree): Generator<Step, void, string> {
  /** MSYS2's table; empty when `ps` gave none in time. */
  function* look(ms: number): Generator<Step, Row[], string> {
    return ps ? tableOf(yield { kind: "look", program: ps, args: ["-e"], ms }) : [];
  }
  /** Runs taskkill, and returns the Windows pids it ended. */
  function* kill(winpids: number[]): Generator<Step, Set<number>, string> {
    const ended = new Set<number>();
    for (let i = 0; i < winpids.length; i += AT_ONCE) {
      const args = [...winpids.slice(i, i + AT_ONCE).flatMap((p) => ["/pid", String(p)]), "/T", "/F"];
      const said = yield { kind: "kill", program: taskkill, args, ms: HELPER_MS };
      // "SUCCESS: The process with PID 12 (child process of PID 34) has been terminated.", in the language of the system.
      // The second number is only the parent, which may have ended long ago: its pid may be another process's by now.
      for (const line of said.split("\n")) {
        const pid = /\d+/.exec(line);
        if (pid) ended.add(Number(pid[0]));
      }
    }
    return ended;
  }

  // Before the kill: it takes away the processes that connect the others.
  let table = yield* look(FIRST_LOOK_MS);
  if (!alive()) return;
  let ended = yield* kill([root]);
  if (!ended.has(root)) notEnded();
  const members = new Members();
  for (let n = 0; table.length && n < MAX_LOOKS; n++) {
    members.grow(table, ended);
    table = yield* look(HELPER_MS);
    members.grow(table);
    const left = table.filter(members.has).map((row) => row.winpid);
    if (!left.length) return;
    ended = yield* kill(left);
  }
}
