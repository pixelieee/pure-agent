// Finding the shell that commands run in on this machine.
import path from "node:path";
import { envVar, findPrograms, isFile } from "./programs.js";

/** A shell exec() runs commands in: its executable, and its name as the model is told it. */
export interface Shell {
  path: string;
  name: "bash" | "PowerShell";
}

// path.win32.basename splits on both / and \, so a Windows path names its program on any platform.
const isPowerShell = (p: string) => /^(pwsh|powershell)(\.exe)?$/i.test(path.win32.basename(p));
/** The shell at a path, or with a name on PATH. */
export const shellAt = (p: string): Shell => ({ path: p, name: isPowerShell(p) ? "PowerShell" : "bash" });

/**
 * The shell for this machine, found as pi finds it. POSIX: /bin/bash. Windows: Git for Windows' bash in
 * Program Files, then a bash.exe on PATH (MSYS2, Cygwin), then Windows PowerShell. The WSL launcher
 * (System32\bash.exe, or WindowsApps\bash.exe from the Microsoft Store) is skipped: it runs Linux, where the working
 * directory has another path.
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
    if (/\\(windows\\(system32|sysnative)|microsoft\\windowsapps)\\bash\.exe$/.test(norm)) return true;
    return !!winRoot && (norm === `${winRoot}\\system32\\bash.exe` || norm === `${winRoot}\\sysnative\\bash.exe`);
  };
  const foundInstalled = installed.find((p) => exists(p));
  if (foundInstalled) return { path: foundInstalled, name: "bash" };
  const raw = lookup ? lookup("bash.exe") : findPrograms("bash.exe", { env, platform, exists });
  const candidates = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const onEnvPath = candidates.find((p) => !!p && !wsl(p));
  return onEnvPath ? { path: onEnvPath, name: "bash" } : { path: "powershell.exe", name: "PowerShell" };
}

/**
 * The arguments for bash to run a command. Given one command alone, bash runs it in its own place, and when that is a
 * script, nothing may be left that links the processes below it to the one that pure started: on Windows a stop would
 * then miss them (see windows-tree.ts). So bash gets it as an argument, takes that out of the command's own ones, and has
 * another line after it. A command can tell it by little: `eval:` in a syntax error, the lines of `set -x`, and `$_` at
 * its start. `shell` is the program that runs it: another one than bash or sh, such as fish, gets the command as it is.
 */
export const bashArgs = (command: string, shell: string): string[] =>
  process.platform === "win32" && /^(bash|sh)(\.exe)?$/i.test(path.win32.basename(shell))
    ? ["-c", 'eval "shift;$1"\n#', "/usr/bin/bash", command]
    : ["-c", command];

let found: Shell | undefined;

/** The shell for this machine, looked for once. */
export const machineShell = (): Shell => (found ??= findShell());
