// How a stdio server is started: which program its `command` stands for, and the environment it gets.
import fs from "node:fs";
import path from "node:path";
import { pathOnlyEnv, resolveProgram } from "@pure-agent/core";

export interface Launch {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * The program to start for a declaration: a name is looked up on PATH only, a path starts from `cwd`. On Windows the
 * program that a script's first line names is looked up here too, so the transport gets an absolute path.
 * @throws when a name is not on PATH
 */
export function launch(command: string, args: string[], env: Record<string, string>, cwd: string): Launch {
  if (process.platform !== "win32") return { command: resolveProgram(command, { env, cwd }), args, env };
  const options = { env, cwd, scripts: true };
  const program = resolveProgram(command.replaceAll('"', ""), options); // the transport ignores quotes in it too
  const childEnv = pathOnlyEnv(env);
  const line = /\.(?:com|exe|bat|cmd)$/i.test(program) ? undefined : shebang(path.resolve(cwd, program));
  if (!line) return { command: program, args, env: childEnv };
  const [interpreter, ...own] = line;
  return { command: resolveProgram(interpreter!, options), args: [...own, program, ...args], env: childEnv };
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
