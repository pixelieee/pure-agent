// How a stdio server is started: which program its `command` stands for, and the environment it gets.
import fs from "node:fs";
import path from "node:path";
import { findProgram, pathOnlyEnv, resolveProgram } from "@pure-agent/core";

export interface Launch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** How many scripts may run one another by their first lines. */
const MAX_SCRIPTS = 4;

/**
 * The program to start for a declaration: a name is looked up on PATH only, a path starts from `cwd`. On Windows the
 * program that a script's first line names is looked up here too, so the transport gets an absolute path.
 * @throws when a name is not on PATH, or on Windows when what runs a script can't be told
 */
export function launch(command: string, args: string[], env: Record<string, string>, cwd: string): Launch {
  if (process.platform !== "win32") return { command: resolveProgram(command, { env, cwd }), args, env };
  const options = { env, cwd, scripts: true };
  let program = resolveProgram(command.replaceAll('"', ""), options); // the transport ignores quotes in it too
  let argv = args;
  for (let scripts = 0; !/\.(?:com|exe|bat|cmd)$/i.test(program); scripts++) {
    const line = shebang(path.resolve(cwd, program));
    if (!line) break;
    if (scripts === MAX_SCRIPTS) throw new Error(`"${command}" is run by too many scripts, one after another`);
    argv = [...line.slice(1), program, ...argv];
    const next = findProgram(line[0]!, options);
    if (!next) throw new Error(`the script ${program} needs "${line[0]}", which is not on PATH`);
    program = next;
  }
  // The transport hands anything but a program to the cmd.exe that ComSpec names.
  if (!/\.(?:com|exe)$/i.test(program) && !path.isAbsolute(process.env.ComSpec ?? ""))
    throw new Error(`"${command}" needs cmd.exe, and the variable ComSpec does not hold its path`);
  return { command: program, args: argv, env: pathOnlyEnv(env) };
}

/** The interpreter that a script's first line names, without its directory, and its argument. */
function shebang(file: string): string[] | undefined {
  let head: string;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const bytes = Buffer.alloc(256);
      head = bytes.toString("utf8", 0, fs.readSync(fd, bytes, 0, bytes.length, 0));
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
  const words = /^#!\s*(\S.*)/.exec(head)?.[1]?.trim().split(/\s+/);
  if (!words) return undefined;
  const name = path.posix.basename(words[0]!);
  const line = name === "env" ? words.slice(words[1] === "-S" ? 2 : 1) : [name, ...words.slice(1)];
  return line.length ? line : undefined;
}
