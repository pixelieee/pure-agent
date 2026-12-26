// DockerExecutor: the agent runs on the host; its tools act inside a container (mini-swe-agent style).
// The container is the sandbox, so resolve() allows any path in it.
import { randomUUID } from "node:crypto";
import { spawn, spawnSync, type SpawnSyncOptions } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { DirEntry, ExecResult, Executor } from "@pure-agent/core";
import { findProgram, resolveProgram, ToolError } from "@pure-agent/core";

/** Run the docker CLI. Output is decoded once at the end, so multi-byte characters split across chunks survive. */
export function docker(
  args: string[],
  opts: { input?: string; timeoutMs?: number; signal?: AbortSignal; strictUtf8?: boolean } = {},
): Promise<ExecResult> {
  return new Promise((resolve, reject) => {
    let program: string;
    try {
      program = resolveProgram("docker");
    } catch (err) {
      return resolve({ stdout: "", stderr: (err as Error).message, exitCode: null });
    }
    const child = spawn(program, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let killed: string | undefined;
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.stderr.on("data", (d: Buffer) => err.push(d));
    const kill = (why: string) => {
      killed = why;
      child.kill();
    };
    const timer = opts.timeoutMs ? setTimeout(() => kill("timeout"), opts.timeoutMs) : undefined;
    const onAbort = () => kill("interrupted");
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const text = (bufs: Buffer[], fatal = false) => new TextDecoder("utf-8", { fatal, ignoreBOM: true }).decode(Buffer.concat(bufs));
    child.on("error", (e) => {
      clearTimeout(timer);
      resolve({ stdout: text(out), stderr: `${text(err)}${e.message}`, exitCode: null });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      try {
        resolve({ stdout: text(out, opts.strictUtf8), stderr: text(err), exitCode: code, killed });
      } catch {
        reject(new ToolError("not UTF-8 text (binary, UTF-16, or another encoding such as Latin-1 or GBK). Use the shell to inspect or convert it."));
      }
    });
    child.stdin.on("error", () => {}); // docker ended without reading its input: its exit code says why
    child.stdin.end(opts.input ?? "");
  });
}

async function check(args: string[], what: string, opts: { input?: string; timeoutMs?: number; strictUtf8?: boolean } = {}): Promise<string> {
  const r = await docker(args, opts);
  if (r.exitCode !== 0) throw new Error(`${what} failed: ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
  return r.stdout;
}

/** Label on every container and image pure-bench makes: `docker rm -f $(docker ps -aq -f label=pure-bench)` cleans up after a Ctrl-C. */
export const LABEL = "pure-bench=1";
/** Label of the containers this process starts, so an interrupt removes exactly those. */
export const RUN_LABEL = `pure-bench.run=${randomUUID()}`;

/** Run a program found on PATH, and wait for it; nothing when it is not there. */
function runFound(name: string, args: string[], options: SpawnSyncOptions): { stdout?: unknown } {
  const program = findProgram(name);
  return program ? spawnSync(program, args, options) : {};
}

/**
 * Remove this run's containers. Called on SIGINT, when dispose() never runs: --rm alone doesn't
 * help, because the containers keep running (sleep). Synchronous, so it finishes before exit.
 */
export function removeRunContainers(run: (name: string, args: string[], options: SpawnSyncOptions) => { stdout?: unknown } = runFound): void {
  const ps = run("docker", ["ps", "-aq", "--filter", `label=${RUN_LABEL}`], { encoding: "utf8", windowsHide: true });
  const ids = String(ps.stdout ?? "")
    .split(/\s+/)
    .filter(Boolean);
  if (ids.length) run("docker", ["rm", "-f", ...ids], { stdio: "ignore", windowsHide: true });
}

let onInterrupt: (() => void) | undefined;
function cleanUpOnInterrupt(): void {
  if (onInterrupt) return;
  onInterrupt = () => {
    removeRunContainers();
    process.exit(130);
  };
  process.once("SIGINT", onInterrupt);
}

/** Image references come from task data: refuse anything docker could read as a flag or that isn't a reference. */
export function checkImageRef(ref: string): string {
  if (typeof ref !== "string" || ref.length > 255 || !/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(ref))
    throw new Error(`invalid image reference ${JSON.stringify(ref)}`);
  return ref;
}

/**
 * Copy one file out of a container and refuse anything that isn't a regular file: docker cp copies a
 * symlink as a link, and reading it on the host would follow it to a host file.
 */
export async function copyOutFile(ex: ContainerExecutor, containerPath: string, hostPath: string): Promise<void> {
  await ex.copyOut(containerPath, hostPath);
  const st = fs.lstatSync(hostPath);
  if (!st.isFile()) {
    fs.rmSync(hostPath, { recursive: true, force: true });
    throw new Error(`${containerPath} is ${st.isSymbolicLink() ? "a symlink" : "not a regular file"}; not copied`);
  }
}

export interface StartOptions {
  workdir: string;
  /** "none" isolates the sandbox from the network. The agent itself runs on the host either way. */
  network?: "none" | "bridge";
  env?: Record<string, string>;
}

/** An executor in a container: what the SWE-bench and Harbor runners need beyond Executor. */
export interface ContainerExecutor extends Executor {
  copyIn(hostPath: string, containerPath: string): Promise<void>;
  copyOut(containerPath: string, hostPath: string): Promise<void>;
  dispose(): Promise<void>;
}

/** Where containers come from. Docker by default; tests pass a fake. */
export interface Sandbox {
  start(image: string, opts: StartOptions): Promise<ContainerExecutor>;
  build(contextDir: string, tag: string): Promise<void>;
}

/** Single-quote a value for sh. */
export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

// Lists one directory as "<type>\t<name>" lines: l = symlink, d = directory, f = anything else.
const LIST = `cd -- "$1" && for f in * .[!.]* ..?*; do [ -e "$f" ] || [ -L "$f" ] || continue; if [ -L "$f" ]; then t=l; elif [ -d "$f" ]; then t=d; else t=f; fi; printf '%s\\t%s\\n' "$t" "$f"; done`;

export class DockerExecutor implements ContainerExecutor {
  readonly platform = "posix" as const;
  readonly shell = "bash";

  constructor(
    readonly container: string,
    readonly cwd: string,
  ) {}

  /** Start a long-lived container from an image and return an executor for it. */
  static async start(image: string, opts: StartOptions): Promise<DockerExecutor> {
    cleanUpOnInterrupt();
    const env = Object.entries(opts.env ?? {}).flatMap(([k, v]) => ["-e", `${k}=${v}`]);
    const id = (
      await check(
        [
          "run",
          "-d",
          "--rm",
          "--label",
          LABEL,
          "--label",
          RUN_LABEL,
          "--network",
          opts.network ?? "bridge",
          "-w",
          opts.workdir,
          ...env,
          "--entrypoint",
          "",
          "--",
          checkImageRef(image),
          "sleep",
          "86400",
        ],
        `docker run ${image}`,
        { timeoutMs: 30 * 60_000 }, // includes pulling the image
      )
    ).trim();
    return new DockerExecutor(id, opts.workdir);
  }

  async exec(command: string, opts: { cwd?: string; timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ExecResult> {
    const limit = opts.timeoutMs ? ["timeout", "-k", "5", String(Math.ceil(opts.timeoutMs / 1000))] : [];
    const r = await docker(["exec", "-w", opts.cwd ?? this.cwd, this.container, ...limit, "bash", "-lc", command], {
      timeoutMs: opts.timeoutMs ? opts.timeoutMs + 15_000 : undefined,
      signal: opts.signal,
    });
    if (opts.timeoutMs && r.exitCode === 124) r.killed = "timeout";
    return r;
  }

  async resolve(p: string): Promise<string> {
    if (!p) throw new ToolError("Empty path.");
    return path.posix.resolve(this.cwd, p);
  }

  async readFile(p: string, opts: { lossy?: boolean } = {}): Promise<string> {
    return check(["exec", this.container, "cat", "--", p], `read ${p}`, { strictUtf8: !opts.lossy });
  }

  async writeFile(p: string, content: string): Promise<void> {
    await check(["exec", "-i", this.container, "sh", "-c", 'mkdir -p "$(dirname "$1")" && cat > "$1"', "sh", p], `write ${p}`, { input: content });
  }

  async list(p: string): Promise<DirEntry[]> {
    const out = await check(["exec", this.container, "sh", "-c", LIST, "sh", p], `list ${p}`);
    return out
      .split("\n")
      .filter(Boolean)
      .map((line) => {
        const [t, name] = [line[0], line.slice(2)];
        return { name, dir: t === "d", symlink: t === "l" };
      });
  }

  async exists(p: string): Promise<boolean> {
    return (await docker(["exec", this.container, "test", "-e", p])).exitCode === 0;
  }

  /** Copy a host file or directory into the container (binary-safe). */
  async copyIn(hostPath: string, containerPath: string): Promise<void> {
    await check(["exec", this.container, "mkdir", "-p", path.posix.dirname(containerPath)], "mkdir");
    await check(["cp", hostPath, `${this.container}:${containerPath}`], `docker cp ${hostPath}`);
  }

  /** Copy a container file or directory to the host. */
  async copyOut(containerPath: string, hostPath: string): Promise<void> {
    await check(["cp", `${this.container}:${containerPath}`, hostPath], `docker cp ${containerPath}`);
  }

  async dispose(): Promise<void> {
    await docker(["rm", "-f", this.container]);
  }
}

/** Build an image from a directory (e.g. a Harbor task's tests/ verifier image). */
export async function dockerBuild(contextDir: string, tag: string): Promise<void> {
  await check(["build", "--label", LABEL, "-t", checkImageRef(tag), "--", contextDir], `docker build ${contextDir}`, { timeoutMs: 60 * 60_000 });
}

/** Is a docker daemon reachable? */
export async function dockerAvailable(): Promise<boolean> {
  return (await docker(["version", "--format", "{{.Server.Version}}"], { timeoutMs: 15_000 })).exitCode === 0;
}

export const dockerSandbox: Sandbox = { start: (image, opts) => DockerExecutor.start(image, opts), build: dockerBuild };
