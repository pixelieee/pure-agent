// LocalExecutor: tools act on this machine, confined to one directory.
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { ToolError, type DirEntry, type ExecResult, type Executor } from "./types.js";

const IS_WINDOWS = process.platform === "win32";

/** Kill a process and everything it started: taskkill /T on Windows, the process group elsewhere. */
function killTree(pid: number | undefined, fallback: () => void): void {
  if (pid === undefined) return fallback();
  if (IS_WINDOWS) {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true }).on("error", fallback);
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    fallback();
  }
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
    return new Promise((resolve) => {
      // On POSIX the shell leads its own process group, so a kill reaches everything it started.
      const child = spawn(cmd, args, { cwd: opts.cwd ?? this.cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: !IS_WINDOWS });
      let stdout = "";
      let stderr = "";
      let killed: string | undefined;
      let done = false;
      child.stdout.on("data", (d: Buffer) => (stdout += d));
      child.stderr.on("data", (d: Buffer) => (stderr += d));
      const finish = (exitCode: number | null, error?: Error) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        clearTimeout(giveUp);
        opts.signal?.removeEventListener("abort", onAbort);
        resolve({ stdout, stderr: error ? `${stderr}${error.message}` : stderr, exitCode, killed });
      };
      let giveUp: NodeJS.Timeout | undefined;
      const kill = (why: string) => {
        if (killed || done) return;
        killed = why;
        killTree(child.pid, () => child.kill("SIGKILL"));
        // A process that escaped the kill can keep the pipes open, and then "close" never comes.
        // Settle shortly after the shell itself exits, and in any case after a few seconds.
        child.once("exit", (code) => setTimeout(() => finish(code), 250));
        giveUp = setTimeout(() => finish(null), 5000);
      };
      const timer = opts.timeoutMs ? setTimeout(() => kill("timeout"), opts.timeoutMs) : undefined;
      const onAbort = () => kill("interrupted");
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      if (opts.signal?.aborted) onAbort();
      child.on("error", (err) => finish(null, err));
      child.on("close", (code) => finish(code));
    });
  }
}
