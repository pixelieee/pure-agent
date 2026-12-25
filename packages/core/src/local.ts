// LocalExecutor: tools act on this machine, confined to one directory.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { ToolError, type DirEntry, type ExecOptions, type ExecResult, type Executor } from "./types.js";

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
  const ps = spawnSync("ps", ["-A", "-o", "pid=", "-o", "ppid="], { encoding: "utf8" });
  if (ps.status === 0 && ps.stdout) {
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
    if (sync) {
      spawnSync("taskkill", args, { stdio: "ignore", windowsHide: true });
      return;
    }
    spawn("taskkill", args, { stdio: "ignore", windowsHide: true })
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

/**
 * Variables that look like credentials, matched case-insensitively (Windows names are):
 * - a name that is, or ends in "_" plus, API_KEY, APIKEY, TOKEN, AUTHTOKEN, SECRET, SECRET_KEY,
 *   ACCESS_KEY, PRIVATE_KEY, PAT, CREDENTIALS or CONNECTION_STRING (GITHUB_TOKEN, NPM_TOKEN,
 *   AWS_SECRET_ACCESS_KEY, GITHUB_PAT), or ends in "__AUTH" (NPM_CONFIG__AUTH);
 * - a name ending in PASSWORD, with or without "_" (DB_PASSWORD, PGPASSWORD);
 * - everything starting with ANTHROPIC_ or OPENAI_ (the agent's own provider settings).
 * MAX_TOKENS, TOKENIZERS_PARALLELISM and OAUTH_TOKEN_URL don't match, nor does GOOGLE_APPLICATION_CREDENTIALS,
 * which holds a file path: hiding it breaks Google tools while the key file stays readable.
 */
const SECRET_ENV =
  /^(?!GOOGLE_APPLICATION_CREDENTIALS$)(?:.*(?:^|_)(?:API_?KEY|(?:AUTH)?TOKEN|SECRET|SECRET_KEY|ACCESS_KEY|PRIVATE_KEY|PAT|CREDENTIALS|CONNECTION_STRING)$|.*__AUTH$|.*PASSWORD$|(?:ANTHROPIC|OPENAI)_)/i;

export interface LocalExecutorOptions {
  /**
   * Shell commands get this process's environment minus variables that look like credentials (see
   * SECRET_ENV above), so a command that prints its environment doesn't put the agent's keys in the
   * log. This only prevents accidental leaks: a command that goes looking can still find them (on
   * Linux, `cat /proc/$PPID/environ`). List names to pass some of them anyway (case-insensitive), or
   * `true` to pass the whole environment unfiltered. An Agent uses a default LocalExecutor; to change
   * this, pass your own: `new Agent({ executor: new LocalExecutor(cwd, { passSecrets: ["GH_TOKEN"] }) })`.
   */
  passSecrets?: boolean | string[];
  /**
   * The shell commands run in: a path to bash or PowerShell (`pwsh`, `powershell`), or the name of one on
   * PATH. By default bash; on Windows, Git for Windows' bash, and Windows PowerShell where there is none
   * (see findShell).
   */
  shell?: string;
}

/** A shell exec() runs commands in: its executable, and its name as the model is told it. */
export interface Shell {
  path: string;
  name: "bash" | "PowerShell";
}

// path.win32.basename splits on both / and \, so a Windows path names its program on any platform.
const isPowerShell = (p: string) => /^(pwsh|powershell)(\.exe)?$/i.test(path.win32.basename(p));
const shellAt = (p: string): Shell => ({ path: p, name: isPowerShell(p) ? "PowerShell" : "bash" });

/** Read a Windows env variable in any case (a plain object is not case-insensitive like process.env); empty is unset. */
function envVar(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const direct = env[name];
  if (direct) return direct;
  const lower = name.toLowerCase();
  return Object.entries(env).find(([k, v]) => k.toLowerCase() === lower && !!v)?.[1];
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Split a Windows PATH on unquoted semicolons and strip quotes, so a quoted ";" never splits an entry. */
function splitWinPath(raw: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quoted = false;
  for (const ch of raw) {
    if (ch === '"') quoted = !quoted;
    else if (ch === ";" && !quoted) {
      out.push(cur.trim());
      cur = "";
    } else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

/** Fully qualified Windows path (drive letter or UNC); rejects relative and drive-root-relative ("\foo") paths. */
const isFullWinPath = (p: string) => /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(p);

/**
 * Every matching executable on Windows PATH, in PATH order. Reading PATH directly instead of running `where`
 * avoids searching the working directory first (a repo's own bash.exe or where.exe must not win), honors the
 * given `env`, and returns every match so a later MSYS2/Cygwin bash is not masked by WSL's System32\bash.exe.
 */
function onPath(exe: string, env: NodeJS.ProcessEnv, exists: (p: string) => boolean): string[] {
  const raw = envVar(env, "PATH");
  if (!raw) return [];
  const hits: string[] = [];
  for (const dir of splitWinPath(raw)) {
    if (!dir || !isFullWinPath(dir)) continue;
    const candidate = path.win32.join(dir, exe);
    if (exists(candidate)) hits.push(candidate);
  }
  return hits;
}

/**
 * The shell for this machine, found as pi finds it. POSIX: /bin/bash. Windows: Git for Windows' bash in
 * Program Files, then a bash.exe on PATH (MSYS2, Cygwin), then Windows PowerShell. The WSL launcher
 * (System32\bash.exe) is skipped: it runs Linux, where the working directory has another path.
 */
export function findShell(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  lookup?: (exe: string) => string | readonly string[] | undefined,
  exists: (p: string) => boolean = isFile,
): Shell {
  if (platform !== "win32") return { path: "/bin/bash", name: "bash" };
  const pf = envVar(env, "ProgramFiles");
  const pf86 = envVar(env, "ProgramFiles(x86)");
  const local = envVar(env, "LOCALAPPDATA");
  const installed = [pf, pf86, local && path.win32.join(local, "Programs")]
    .filter((d): d is string => !!d)
    .map((d) => path.win32.join(d, "Git", "bin", "bash.exe"));
  const rawWinRoot = envVar(env, "SystemRoot") ?? envVar(env, "windir");
  const winRoot = rawWinRoot && path.win32.normalize(rawWinRoot).replace(/\\+$/, "").toLowerCase();
  const wsl = (p: string) => {
    const norm = path.win32.normalize(p).toLowerCase();
    if (/\\windows\\(system32|sysnative)\\bash\.exe$/.test(norm)) return true;
    return !!winRoot && (norm === `${winRoot}\\system32\\bash.exe` || norm === `${winRoot}\\sysnative\\bash.exe`);
  };
  const foundInstalled = installed.find((p) => exists(p));
  if (foundInstalled) return { path: foundInstalled, name: "bash" };
  const raw = lookup ? lookup("bash.exe") : onPath("bash.exe", env, exists);
  const candidates = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const onEnvPath = candidates.find((p) => !!p && !wsl(p));
  return onEnvPath ? { path: onEnvPath, name: "bash" } : { path: "powershell.exe", name: "PowerShell" };
}

let machineShell: Shell | undefined;

function childEnv(pass: boolean | string[] = false): NodeJS.ProcessEnv | undefined {
  if (pass === true) return undefined; // spawn's default: process.env as it is
  const allowed = new Set((pass || []).map((n) => n.toUpperCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!SECRET_ENV.test(name) || allowed.has(name.toUpperCase())) env[name] = value;
  }
  return env;
}

/**
 * PowerShell -Command exits 1, not the native exit code, when the last command failed. This suffix
 * goes after the command: on failure, it sets the exit code to $LASTEXITCODE when that is a non-zero
 * number, else 1. A command that succeeded, or ended in its own `exit`, is unaffected.
 * - The ";" line ends the command's last statement, so an unfinished one ("$x =", "Get-Date |")
 *   stays a parse error instead of merging with the next line; a trailing comment or backtick can't
 *   swallow it either. No quotes or "#>", so an unclosed string or block comment stays an error too.
 * - SetShouldExit, not `exit`: `exit` would drop formatted output that hasn't been printed yet.
 * - It has to run in the same script as the command, to see $?, so a top-level Write-Error, which
 *   PowerShell 5.1 labels with the whole script's text, shows this suffix in that label as well.
 */
const PS_EXIT = "\n;\nif (-not $?) { $host.SetShouldExit($(if ($LASTEXITCODE -is [int] -and $LASTEXITCODE -ne 0) { $LASTEXITCODE } else { 1 })) }";

function isOutside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return rel === ".." || rel.startsWith(".." + path.sep) || path.isAbsolute(rel);
}

export class LocalExecutor implements Executor {
  readonly cwd: string;
  readonly platform = IS_WINDOWS ? ("win32" as const) : ("posix" as const);
  /** The shell's name, as the model is told it: "bash" or "PowerShell". */
  readonly shell: "bash" | "PowerShell";
  /** The shell's executable. */
  readonly shellPath: string;

  private readonly passSecrets: boolean | string[];

  /**
   * @param cwd working directory; file access outside it is refused.
   * @param options see LocalExecutorOptions; by default credential-like variables are kept from the shell.
   */
  constructor(cwd: string = process.cwd(), options: LocalExecutorOptions = {}) {
    this.passSecrets = options.passSecrets ?? false;
    const explicit = options.shell?.trim();
    const shell = explicit ? shellAt(explicit) : (machineShell ??= findShell());
    this.shell = shell.name;
    this.shellPath = shell.path;
    // The native realpath, like fsp.realpath in resolve(): on Windows the JS one keeps 8.3 short
    // names (C:\Users\RUNNER~1) while the native one expands them, so the two never compare equal.
    this.cwd = fs.realpathSync.native(cwd);
  }

  async resolve(p: string): Promise<string> {
    const target = path.resolve(this.cwd, p);
    if (isOutside(this.cwd, target)) throw new ToolError(`Path "${p}" is outside the working directory.`);
    await this.checkLinks(target, p);
    return target;
  }

  /**
   * Throw ToolError unless `abs`, with every symlink on it followed, stays inside cwd: canonicalize
   * the nearest existing ancestor. A dangling link fails realpath, so follow it by hand (readlink)
   * instead of trusting its parent; otherwise writing through it would create its target wherever
   * it points. Only a missing component moves the check up a level; any other error refuses.
   */
  private async checkLinks(abs: string, p: string): Promise<void> {
    const outside = () => new ToolError(`Path "${p}" resolves outside the working directory.`);
    const unchecked = (why: unknown) =>
      new ToolError(`Path "${p}" can't be checked (${(why as NodeJS.ErrnoException)?.code ?? why}), so it is refused.`);
    const missing = (err: unknown): undefined => {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw unchecked(err);
      return undefined;
    };
    let probe = abs;
    let rest: string[] = []; // components below probe that don't exist yet
    for (let hops = 0; ; ) {
      let real: string | undefined;
      try {
        real = await fsp.realpath(probe);
      } catch (err) {
        missing(err); // or a dangling link: lstat tells
      }
      if (real !== undefined) {
        if (isOutside(this.cwd, path.join(real, ...rest))) throw outside();
        return;
      }
      const st = await fsp.lstat(probe).catch(missing);
      if (st?.isSymbolicLink()) {
        if (++hops > 40) throw unchecked("ELOOP");
        let link: string;
        let base: string;
        try {
          link = await fsp.readlink(probe);
          base = await fsp.realpath(path.dirname(probe));
        } catch (err) {
          throw unchecked(err);
        }
        // ".." after a name in the link goes through that name if it is a link, while
        // path.resolve drops both: refuse rather than guess. Leading ".." from a real dir is exact.
        const parts = link.split(/[\\/]+/);
        if (parts.some((s, i) => s === ".." && parts.slice(0, i).some((q) => q !== ".." && q !== "" && q !== "."))) {
          throw unchecked('".." inside a link');
        }
        probe = path.resolve(base, link);
        continue;
      }
      const parent = path.dirname(probe);
      if (parent === probe) throw unchecked("ENOENT");
      rest = [path.basename(probe), ...rest];
      probe = parent;
    }
  }

  async readFile(p: string, opts: { lossy?: boolean } = {}): Promise<string> {
    // O_NONBLOCK: a plain open of a FIFO waits for a writer, holding a libuv pool thread (and the
    // process) until one comes, even after the caller gave up. A FIFO, socket or device is refused:
    // it can block or never end (/dev/zero). A directory still fails below with EISDIR.
    const fh = await fsp.open(p, fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0));
    let bytes: Buffer;
    try {
      const st = await fh.stat();
      if (!st.isFile() && !st.isDirectory()) throw new ToolError("not a regular file (a FIFO, socket or device). Use the shell to read it.");
      bytes = await fh.readFile();
    } finally {
      await fh.close();
    }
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
    try {
      await fsp.mkdir(path.dirname(p), { recursive: true });
      await fsp.writeFile(p, content, "utf8");
    } catch (err) {
      throw (await this.danglingLink(p)) ?? err;
    }
  }

  /**
   * A ToolError naming the dangling link on `abs` or its nearest existing ancestor, if there is one.
   * resolve() allows such a link when its target is inside, but mkdir can't create a directory
   * through it, and the raw error ("ENOENT ... mkdir") doesn't say why.
   */
  private async danglingLink(abs: string): Promise<ToolError | undefined> {
    for (let p = abs; p !== path.dirname(p); p = path.dirname(p)) {
      const st = await fsp.lstat(p).catch(() => undefined);
      if (!st) continue; // missing: look one level up
      if (
        !st.isSymbolicLink() ||
        (await fsp.stat(p).then(
          () => true,
          () => false,
        ))
      )
        return undefined;
      const rel = (q: string) => path.relative(this.cwd, q).split(path.sep).join("/");
      return new ToolError(
        `Can't write "${rel(abs)}": "${rel(p)}" is a link whose target doesn't exist. Create the target first, or remove the link.`,
      );
    }
    return undefined;
  }

  async list(p: string): Promise<DirEntry[]> {
    const entries = await fsp.readdir(p, { withFileTypes: true });
    return Promise.all(
      entries.map(async (e) => {
        if (!e.isSymbolicLink()) return { name: e.name, dir: e.isDirectory(), symlink: false };
        // A link (or junction) is a dir if it leads to one; a dangling link is not. Walks still don't
        // enter it: the symlink flag stops them.
        const dir = await fsp.stat(path.join(p, e.name)).then(
          (s) => s.isDirectory(),
          () => false,
        );
        return { name: e.name, dir, symlink: true };
      }),
    );
  }

  exists(p: string): Promise<boolean> {
    return fsp.stat(p).then(
      () => true,
      () => false,
    );
  }

  exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
    const [cmd, args] =
      this.shell === "PowerShell"
        ? [this.shellPath, ["-NoProfile", "-NonInteractive", "-Command", command + PS_EXIT]]
        : [this.shellPath, ["-c", command]];
    if (opts.signal?.aborted) return Promise.resolve({ stdout: "", stderr: "", exitCode: null, killed: "interrupted" });
    return new Promise((resolve) => {
      const child = spawn(cmd, args, {
        cwd: opts.cwd ?? this.cwd,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        env: childEnv(this.passSecrets),
      });
      const pid = child.pid;
      if (pid !== undefined) track(pid);
      let stdout = "";
      let stderr = "";
      let killed: string | undefined;
      let exited = false;
      let done = false;
      const timers: NodeJS.Timeout[] = [];
      // Decode as a stream: a multi-byte character can be split across two chunks (#116).
      const outText = new StringDecoder("utf8");
      const errText = new StringDecoder("utf8");
      const show = (text: string) => {
        if (!text || done || !opts.onOutput) return;
        try {
          opts.onOutput(text);
        } catch {
          // Display only: a failing listener never fails the command.
        }
      };
      child.stdout.on("data", (d: Buffer) => {
        const text = outText.write(d);
        stdout += text;
        show(text);
      });
      child.stderr.on("data", (d: Buffer) => {
        const text = errText.write(d);
        stderr += text;
        show(text);
      });
      const finish = (exitCode: number | null, error?: Error) => {
        if (done) return;
        done = true;
        timers.forEach(clearTimeout);
        opts.signal?.removeEventListener("abort", onAbort);
        if (pid !== undefined) running.delete(pid);
        // Stop reading: a background process the command left behind may still hold the pipes.
        child.stdout.destroy();
        child.stderr.destroy();
        stdout += outText.end();
        stderr += errText.end();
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
              stderr += errText.end();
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
