// LocalExecutor: tools act on this machine, confined to one directory.
import { spawn } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { ToolError, type DirEntry, type ExecResult, type Executor } from "./types.js";

const IS_WINDOWS = process.platform === "win32";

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

  async readFile(p: string, opts: { lossy?: boolean } = {}): Promise<string> {
    const bytes = await fsp.readFile(p);
    // By default refuse rather than decode lossily: an edit would write U+FFFD back over every byte
    // that isn't valid UTF-8 (a Latin-1 "é", a GBK file). ignoreBOM keeps a BOM, so writes keep it.
    try {
      return new TextDecoder("utf-8", { fatal: !opts.lossy, ignoreBOM: true }).decode(bytes);
    } catch (err) {
      if (!(err instanceof TypeError)) throw err; // e.g. a file too large for one string
      throw new ToolError("not UTF-8 text (binary, UTF-16, or another encoding such as Latin-1 or GBK). Use the shell to inspect or convert it.");
    }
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
      const child = spawn(cmd, args, { cwd: opts.cwd ?? this.cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
      let stdout = "";
      let stderr = "";
      let killed: string | undefined;
      child.stdout.on("data", (d: Buffer) => (stdout += d));
      child.stderr.on("data", (d: Buffer) => (stderr += d));
      const kill = (why: string) => {
        killed = why;
        child.kill();
      };
      const timer = opts.timeoutMs ? setTimeout(() => kill("timeout"), opts.timeoutMs) : undefined;
      const onAbort = () => kill("interrupted");
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      const finish = (exitCode: number | null, error?: Error) => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
        resolve({ stdout, stderr: error ? `${stderr}${error.message}` : stderr, exitCode, killed });
      };
      child.on("error", (err) => finish(null, err));
      child.on("close", (code) => finish(code));
    });
  }
}
