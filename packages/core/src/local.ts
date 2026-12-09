// LocalExecutor: tools act on this machine, confined to one directory.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { ToolError, type DirEntry, type ExecResult, type Executor } from "./types.js";

const IS_WINDOWS = process.platform === "win32";

/** Kill a process and everything it started: taskkill /T on Windows, the process group elsewhere. */
function killTree(pid: number, fallback: () => void): void {
  if (IS_WINDOWS) {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true })
      .on("error", fallback)
      .on("exit", (code) => code !== 0 && fallback());
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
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
    for (const p of running) {
      try {
        if (IS_WINDOWS) spawnSync("taskkill", ["/pid", String(p), "/T", "/F"], { stdio: "ignore", windowsHide: true });
        else process.kill(-p, "SIGKILL");
      } catch {
        // already gone
      }
    }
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
      // On POSIX the shell leads its own process group, so a kill reaches everything it started.
      const child = spawn(cmd, args, { cwd: opts.cwd ?? this.cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: !IS_WINDOWS });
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
        killed = why;
        if (exited) {
          // The shell is gone and only something it left in the background holds the pipes.
          // Its PID may already belong to another process, so don't kill by it: just stop waiting.
          finish(child.exitCode);
          return;
        }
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
