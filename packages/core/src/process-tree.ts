// Ending a process with everything it started, and doing so for the commands still running when this process exits.
import { execFile, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { machineShell, shellAt } from "./find-shell.js";
import { findProgram, isFile } from "./programs.js";
import { endWindowsTree, type Step } from "./windows-tree.js";

const IS_WINDOWS = process.platform === "win32";

/**
 * PIDs of `pid` and every process below it, from one `ps` snapshot (POSIX). Commands stay in the
 * terminal's process group, so Ctrl+C and a closed terminal still reach them; a timeout walks the
 * tree instead of signalling a group.
 */
function treeOf(pid: number): number[] {
  const children = new Map<number, number[]>();
  for (const [p, pp] of parentPairs()) children.set(pp, [...(children.get(pp) ?? []), p]);
  const out = [pid];
  for (let i = 0; i < out.length; i++) out.push(...(children.get(out[i]!) ?? []));
  return out;
}

/** [pid, ppid] for every process: from `ps`, or from /proc where `ps` isn't installed (slim images). */
function parentPairs(): [number, number][] {
  const program = findProgram("ps");
  const ps = program && spawnSync(program, ["-A", "-o", "pid=", "-o", "ppid="], { encoding: "utf8" });
  if (ps && ps.status === 0 && ps.stdout) {
    return ps.stdout
      .split("\n")
      .map((line) => line.trim().split(/\s+/).map(Number) as [number, number])
      .filter(([p, pp]) => p > 0 && pp >= 0);
  }
  const pairs: [number, number][] = [];
  let entries: string[] = [];
  try {
    entries = fs.readdirSync("/proc").filter((e) => /^\d+$/.test(e));
  } catch {
    return pairs; // neither ps nor /proc: only the shell itself will be killed
  }
  for (const e of entries) {
    try {
      // /proc/<pid>/stat: "pid (comm) state ppid ...". comm may contain spaces and parentheses,
      // so read the fields after the last ")".
      const stat = fs.readFileSync(`/proc/${e}/stat`, "utf8");
      const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
      if (Number.isInteger(ppid)) pairs.push([Number(e), ppid]);
    } catch {
      // exited while we were reading
    }
  }
  return pairs;
}

/** How long killTree() may take. On a busy Windows it takes a second or two. */
export const KILL_MS = IS_WINDOWS ? 10_000 : 5_000;
/** How long the commands still running may hold up the exit of this process, on Windows. */
const EXIT_MS = 5_000;
/** The least that taskkill gets then, for each command. */
const LAST_KILL_MS = 1_000;

/** For the programs that end a tree: their output is numbers and ASCII words. */
const HELPER = { encoding: "latin1", windowsHide: true, maxBuffer: 16_000_000 } as const;

/** MSYS2's `ps`, beside the bash that ran the command, or else beside the one that this machine uses. */
function msysPs(shell: string | undefined): string | undefined {
  const bashes = [...(shell ? [shellAt(shell)] : []), machineShell()].filter((s) => s.name === "bash" && path.isAbsolute(s.path));
  // Git for Windows: bin\bash.exe starts usr\bin\bash.exe, and the other programs are there.
  const folders = bashes.flatMap((s) => [path.dirname(s.path), path.join(path.dirname(s.path), "..", "usr", "bin")]);
  return folders.map((dir) => path.join(dir, "ps.exe")).find(isFile);
}

type Steps = Generator<Step, void, string>;

/** The steps that end a tree on Windows; undefined without taskkill. */
function windowsSteps(pid: number, notEnded: () => void): Steps | undefined {
  const taskkill = findProgram("taskkill");
  return taskkill ? endWindowsTree(pid, { taskkill, ps: msysPs(running.get(pid)), alive: () => running.has(pid), notEnded }) : undefined;
}

/** Run one step. A failure has its output too: taskkill fails when one of several processes is gone already. */
export function runStep({ program, args, ms }: Step): Promise<string> {
  return new Promise((resolve) => {
    try {
      execFile(program, args, { ...HELPER, timeout: ms }, (_, stdout) => resolve(stdout ?? ""));
    } catch {
      resolve(""); // Windows did not start it
    }
  });
}

/**
 * The kills on Windows that are not done, by the pid of the command, each with the step that runs now. If this process
 * exits, they are finished from that step on. Only the answer of a taskkill that is running at that moment is lost, and with
 * it what taskkill could not find. Exported for the tests.
 */
export const underWay = new Map<number, { steps: Steps; step: Step }>();

async function killWindowsTree(pid: number, steps: Steps): Promise<void> {
  for (let next = steps.next(); !next.done; next = steps.next(await runStep(next.value))) underWay.set(pid, { steps, step: next.value });
  underWay.delete(pid);
}

/** The calls of killTree() that have not returned. */
const kills = new Set<Promise<void>>();

/** Resolves when the kills begun so far are done, KILL_MS after the last of them began at the latest. */
export async function killsDone(): Promise<void> {
  await Promise.all(kills);
}

/**
 * Kill a live child of this process and everything it started. Resolves when that is done, or has taken KILL_MS and goes
 * on; never rejects. `fallback` is called when the child could not be killed this way. The child is one given to `track`.
 */
export function killTree(pid: number, fallback: () => void): Promise<void> {
  const kill = endTree(pid, fallback).finally(() => kills.delete(kill));
  kills.add(kill);
  return kill;
}

async function endTree(pid: number, fallback: () => void): Promise<void> {
  if (!IS_WINDOWS) return killPosixTree(pid, fallback);
  const steps = windowsSteps(pid, fallback);
  if (!steps) return fallback();
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<void>((resolve) => (timer = setTimeout(resolve, KILL_MS)));
  await Promise.race([killWindowsTree(pid, steps), limit]);
  clearTimeout(timer);
}

/** End the commands still running, for when this process exits: each step is done on return. */
function killAllSync(): void {
  if (!IS_WINDOWS) return [...running.keys()].forEach((pid) => killPosixTree(pid, () => {}));
  const until = Date.now() + EXIT_MS;
  let looks = true;
  const run = ({ kind, program, args, ms }: Step): string => {
    const left = Math.min(ms, until - Date.now());
    if (kind === "look" && (!looks || left <= 0)) return "";
    const said = spawnSync(program, args, { ...HELPER, timeout: kind === "look" ? left : Math.max(left, LAST_KILL_MS) });
    // A `ps` that hangs once would do so again.
    if (kind === "look" && said.error) looks = false;
    return said.stdout ?? "";
  };
  const finish = (steps: Steps, step: Step | undefined) => {
    for (let next = step ? steps.next(run(step)) : steps.next(); !next.done; ) next = steps.next(run(next.value));
  };
  for (const { steps, step } of underWay.values()) finish(steps, step);
  for (const pid of running.keys()) {
    const steps = underWay.has(pid) ? undefined : windowsSteps(pid, () => {});
    if (steps) finish(steps, undefined);
  }
}

function killPosixTree(pid: number, fallback: () => void): void {
  const signal = (p: number, sig: NodeJS.Signals) => {
    try {
      process.kill(p, sig);
    } catch {
      // already gone
    }
  };
  // Freeze the tree so nothing in it can start new processes, look again to catch anything
  // started in the meantime, then kill everything found.
  signal(pid, "SIGSTOP");
  const first = treeOf(pid);
  first.forEach((p) => signal(p, "SIGSTOP"));
  const all = new Set([...first, ...treeOf(pid)]);
  all.forEach((p) => signal(p, "SIGKILL"));
  try {
    process.kill(pid, 0);
    fallback(); // the shell survived SIGKILL somehow
  } catch {
    // gone, as intended
  }
}

/**
 * Commands (and hook commands) still running, by pid, with the shell that runs each if it is known. If this process
 * exits, they are killed with it.
 */
export const running = new Map<number, string | undefined>();
let cleanupInstalled = false;
/**
 * Add a command that was just started, with the shell that runs it, if one does. Whoever adds it deletes it from `running`
 * once it has exited, not before.
 */
export function track(pid: number, shell?: string): void {
  running.set(pid, shell);
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  process.once("exit", killAllSync);
}
