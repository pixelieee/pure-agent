// LocalExecutor: tools act on this machine, confined to one directory.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { ToolError, type DirEntry, type ExecResult, type Executor } from "./types.js";

const IS_WINDOWS = process.platform === "win32";

/**
 * PIDs of `pid` and every process below it, from one `ps` snapshot (POSIX). Commands stay in the
 * terminal's process group, so Ctrl+C and a closed terminal still reach them; a timeout walks the
 * tree instead of signalling a group.
 */
function treeOf(pid: number): number[] {
  const ps = spawnSync("ps", ["-A", "-o", "pid=", "-o", "ppid="], { encoding: "utf8" });
  const children = new Map<number, number[]>();
  for (const line of (ps.stdout ?? "").split("\n")) {
    const [p, pp] = line.trim().split(/\s+/).map(Number);
    if (!p || pp === undefined) continue;
    children.set(pp, [...(children.get(pp) ?? []), p]);
  }
  const out = [pid];
  for (let i = 0; i < out.length; i++) out.push(...(children.get(out[i]!) ?? []));
  return out;
}

/** Kill a live process and everything it started: taskkill /T on Windows, the ps tree elsewhere. */
function killTree(pid: number, fallback: () => void, sync = false): void {
  if (IS_WINDOWS) {
    const args = ["/pid", String(pid), "/T", "/F"];
    if (sync) {
      spawnSync("taskkill", args, { stdio: "ignore", windowsHide: true });
      return;
    }
    spawn("taskkill", args, { stdio: "ignore", windowsHide: true })
      .on("error", fallback)
      .on("exit", (code) => code !== 0 && fallback());
    return;
  }
  // Stop the shell first so it can't start anything new, then the rest of the tree.
  for (const p of treeOf(pid)) {
    try {
      process.kill(p, p === pid ? "SIGSTOP" : "SIGKILL");
    } catch {
      // already gone
    }
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    fallback();
  }
}

/** Shells still running. If the agent's process exits, they are killed with it. */
const running = new Set<number>();
let cleanupInstalled = false;
function track(pid: number): void {
  running.add(pid);
  if (cleanupInstalled) return;
  cleanupInstalled = true;
  process.once("exit", () => {
    for (const p of running) killTree(p, () => {}, true);
  });
}

function isOutside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel);
}

export class LocalExecutor implements Executor {
  readonly cwd: string;
  readonly platform = IS_WINDOWS ? ("win32" as const) : ("posix" as const);
  readonly shell = IS_WINDOWS ? "PowerShell" : "bash";

  /** @param cwd working directory; file access outside it is refused. */
  constructor(cwd: string = process.cwd()) {
    // The native realpath, like fsp.realpath in resolve(): on Windows the JS one keeps 8.3 short
    // names (C:\Users\RUNNER~1) while the native one expands them, so the two never compare equal.
    this.cwd = fs.realpathSync.native(cwd);
  }

  async resolve(p: string): Promise<string> {
    const target = path.resolve(this.cwd, p);
    if (isOutside(this.cwd, target)) throw new ToolError(`Path "${p}" is outside the working directory.`);
    // Canonicalize the nearest existing ancestor so a symlink can't lead outside.
    let probe = target;
    for (;;) {
      try {
        if (isOutside(this.cwd, await fsp.realpath(probe))) throw new ToolError(`Path "${p}" resolves outside the working directory.`);
        return target;
      } catch (err) {
        if (err instanceof ToolError) throw err;
        const parent = path.dirname(probe);
        if (parent === probe) return target;
        probe = parent;
      }
    }
  }

  readFile(p: string): Promise<string> {
    return fsp.readFile(p, "utf8");
  }

  async writeFile(p: string, content: string): Promise<void> {
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, content, "utf8");
  }

  async list(p: string): Promise<DirEntry[]> {
    return (await fsp.readdir(p, { withFileTypes: true })).map((e) => ({ name: e.name, dir: e.isDirectory() }));
  }

  exists(p: string): Promise<boolean> {
    return fsp.stat(p).then(
      () => true,
      () => false,
    );
  }

  exec(command: string, opts: { cwd?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ExecResult> {
    const [cmd, args] = IS_WINDOWS
      ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command]]
      : ["/bin/bash", ["-c", command]];
    if (opts.signal?.aborted) return Promise.resolve({ stdout: "", stderr: "", exitCode: null, killed: "interrupted" });
    return new Promise((resolve) => {
      const child = spawn(cmd, args, { cwd: opts.cwd ?? this.cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      const pid = child.pid;
      if (pid !== undefined) track(pid);
      let stdout = "";
      let stderr = "";
      let killed: string | undefined;
      let exited = false;
      let done = false;
      const timers: NodeJS.Timeout[] = [];
      child.stdout.on("data", (d: Buffer) => (stdout += d));
      child.stderr.on("data", (d: Buffer) => (stderr += d));
      const finish = (exitCode: number | null, error?: Error) => {
        if (done) return;
        done = true;
        timers.forEach(clearTimeout);
        opts.signal?.removeEventListener("abort", onAbort);
        if (pid !== undefined) running.delete(pid);
        // Stop reading: a background process the command left behind may still hold the pipes.
        child.stdout.destroy();
        child.stderr.destroy();
        resolve({ stdout, stderr: error ? `${stderr}${error.message}` : stderr, exitCode, killed });
      };
      const kill = (why: string) => {
        if (killed || done) return;
        if (exited) {
          // The shell has finished; something it left in the background still holds the pipes.
          // Its PID may belong to another process by now, so don't kill by it. Give "close" a moment
          // (the normal case when the timeout races the end of the command), then stop waiting.
          timers.push(
            setTimeout(() => {
              stderr += `${stderr && !stderr.endsWith("\n") ? "\n" : ""}(stopped waiting: a background process the command started is still running and holding its output open)`;
              finish(child.exitCode);
            }, 250),
          );
          return;
        }
        killed = why;
        if (pid !== undefined) killTree(pid, () => child.kill("SIGKILL"));
        else child.kill("SIGKILL");
        timers.push(setTimeout(() => finish(null), 5000));
      };
      child.on("exit", (code) => {
        exited = true;
        if (pid !== undefined) running.delete(pid);
        // After a kill, a survivor can keep the pipes open so "close" never comes: settle soon.
        if (killed) timers.push(setTimeout(() => finish(code), 250));
      });
      if (opts.timeoutMs) timers.push(setTimeout(() => kill("timeout"), opts.timeoutMs));
      const onAbort = () => kill("interrupted");
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      child.on("error", (err) => finish(null, err));
      child.on("close", (code) => finish(code));
    });
  }
}
