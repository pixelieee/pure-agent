// Finding the program a name stands for: on PATH, never in the working directory. Every program this package and
// the ones above it start by name goes through here, so a name means the same program in every directory.
import fs from "node:fs";
import path from "node:path";

export interface ProgramOptions {
  /** Whose PATH (and, with `scripts`, PATHEXT) is read. Default: this process's. */
  env?: Record<string, string | undefined>;
  /** What a relative path starts from. Default: this process's working directory. */
  cwd?: string;
  /**
   * Windows: also find what only a shell can run, by PATHEXT (`npx.cmd`), or a file without an extension.
   * Default: .com and .exe, which spawn() can start.
   */
  scripts?: boolean;
  /** Default: this machine's. */
  platform?: NodeJS.Platform;
  /** Whether a file is there and can be run. Default: asks the file system. */
  exists?: (p: string) => boolean;
}

/** Read a Windows env variable in any case (a plain object is not case-insensitive like process.env); empty is unset. */
export function envVar(env: Record<string, string | undefined>, name: string): string | undefined {
  const direct = env[name];
  if (direct) return direct;
  const lower = name.toLowerCase();
  return Object.entries(env).find(([k, v]) => k.toLowerCase() === lower && !!v)?.[1];
}

/** A file, on Windows also an app execution alias (WindowsApps\pwsh.exe), which can be started but not read. */
export function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EACCES" && process.platform === "win32" && isLink(p);
  }
}

function isLink(p: string): boolean {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function isExecutable(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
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

/** The absolute directories of PATH, in order; empty and relative entries are left out. */
function searchDirs(env: Record<string, string | undefined>, win: boolean): string[] {
  if (win) return splitWinPath(envVar(env, "PATH") ?? "").filter(isFullWinPath);
  return (env.PATH ?? "/usr/local/bin:/usr/bin:/bin").split(":").filter((d) => d.startsWith("/"));
}

/** Whether `command` says where the program is, instead of only naming it. */
const isPath = (command: string, win: boolean) => (win ? /[\\/:]/ : /\//).test(command);

function* search(command: string, options: ProgramOptions): Generator<string> {
  const { env = process.env, platform = process.platform, scripts = false } = options;
  const win = platform === "win32";
  const exists = options.exists ?? (win ? isFile : isExecutable);
  const p = win ? path.win32 : path.posix;
  if (!command) return;
  const bases = isPath(command, win) ? [p.resolve(options.cwd ?? process.cwd(), command)] : searchDirs(env, win).map((dir) => p.join(dir, command));
  if (!win) {
    for (const base of bases) if (exists(base)) yield base;
    return;
  }
  const extensions = scripts ? (envVar(env, "PATHEXT") ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [".com", ".exe"];
  const own = p.extname(command).toLowerCase();
  // npm puts a script for sh, `my.tool`, beside `my.tool.cmd`: with scripts, a name goes as it is only by an extension of Windows'.
  const asIs = scripts ? extensions.some((ext) => ext.toLowerCase() === own) : own !== "";
  for (const base of bases) for (const ext of asIs ? ["", ...extensions] : extensions) if (exists(base + ext)) yield base + ext;
  if (scripts && !asIs) for (const base of bases) if (exists(base)) yield base;
}

/**
 * Every program `command` can stand for, as absolute paths, best first. A name is looked up on PATH only; a path
 * (`./server`, `C:\tools\x`) starts from `cwd`. On Windows the usual extensions are tried when it has none.
 */
export const findPrograms = (command: string, options: ProgramOptions = {}): string[] => [...search(command, options)];

/** The first of findPrograms(), or undefined when there is none. Looks no further: a drive later in PATH may be gone. */
export const findProgram = (command: string, options: ProgramOptions = {}): string | undefined => search(command, options).next().value ?? undefined;

/**
 * What to hand to spawn() for `command`: the absolute path of the program it names. A path that leads nowhere comes
 * back as it is, for spawn() to report.
 * @throws an Error with code ENOENT when a name is not on PATH
 */
export function resolveProgram(command: string, options: ProgramOptions = {}): string {
  const found = findProgram(command, options);
  if (found) return found;
  const win = (options.platform ?? process.platform) === "win32";
  if (isPath(command, win)) return command;
  const names = win && !options.scripts && !command.includes(".") ? `no ${command}.exe` : `"${command}" is not`;
  throw Object.assign(new Error(`${names} on PATH (a program in the project needs its path, such as ./${command})`), { code: "ENOENT" });
}

const PATH_ONLY = "NoDefaultCurrentDirectoryInExePath";

/** `env` for a child process, telling Windows (cmd.exe above all) to look up names on PATH only as well. */
export function pathOnlyEnv<T extends Record<string, string | undefined>>(env: T, platform: NodeJS.Platform = process.platform): T {
  if (platform !== "win32") return env;
  const others = Object.entries(env).filter(([name]) => name.toLowerCase() !== PATH_ONLY.toLowerCase());
  return Object.fromEntries([...others, [PATH_ONLY, "1"]]) as T;
}

/**
 * The arguments with which bash or sh runs `command`. On Windows the command gets a space in front: spawn() puts only an
 * argument with a space, a tab or a quote in quotes, and Git's bash takes any other apart, at a line break for one.
 */
export const shellArgs = (command: string, platform: NodeJS.Platform = process.platform): string[] => [
  "-c",
  platform === "win32" ? ` ${command}` : command,
];
