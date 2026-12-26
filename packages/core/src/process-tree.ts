// Ending a process with everything it started, and doing so for the commands still running when this process exits.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { findProgram } from "./programs.js";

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

/** Kill a live process and everything it started: taskkill /T on Windows, the ps tree elsewhere. */
export function killTree(pid: number, fallback: () => void, sync = false): void {
  if (IS_WINDOWS) {
    const args = ["/pid", String(pid), "/T", "/F"];
    const taskkill = findProgram("taskkill");
    if (!taskkill) return fallback();
    if (sync) {
      spawnSync(taskkill, args, { stdio: "ignore", windowsHide: true });
      return;
    }
    spawn(taskkill, args, { stdio: "ignore", windowsHide: true })
      .on("error", fallback)
      .on("exit", (code) => code !== 0 && fallback());
    return;
  }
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

/** Shells (and hook commands) still running. If the agent's process exits, they are killed with it. */
export const running = new Set<number>();
let cleanupInstalled = false;
export function track(pid: number): void {
  running.add(pid);
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  process.once("exit", () => {
    for (const p of running) killTree(p, () => {}, true);
  });
}
