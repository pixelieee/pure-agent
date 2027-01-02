import type { ExecResult, Tool } from "../types.js";
import { truncate } from "./util.js";

const STDOUT_MAX = 20_000;
const STDERR_MAX = 10_000;

/** What the shell tool is given. */
export interface ShellInput {
  description?: string;
  command: string;
  timeout_seconds?: number;
}

/** The parts of the description that hold for every shell tool, this one and the one with background commands. */
export const SHELL_TEXT = {
  what:
    "Run a shell command in the working directory. Returns exit code, stdout and stderr. " +
    "stdin is empty, so a command that reads input gets end of file.",
  cut: `Output over ${STDOUT_MAX.toLocaleString("en-US")} characters (stdout) or ${STDERR_MAX.toLocaleString("en-US")} (stderr) keeps its start and end, with the number of characters left out.`,
};

/** A command's result as the model gets it. `waited`: the seconds after which it was killed, if it was for that. */
export function shellResult(r: ExecResult, waited?: number): string {
  const killed = r.killed === "timeout" ? ` (timed out${waited === undefined ? "" : ` after ${waited}s`})` : r.killed ? ` (${r.killed})` : "";
  return [
    `Exit code: ${r.exitCode ?? "none"}${killed}`,
    r.stdout && `stdout:\n${truncate(r.stdout, STDOUT_MAX, r.printed?.stdout)}`,
    r.stderr && `stderr:\n${truncate(r.stderr, STDERR_MAX, r.printed?.stderr)}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}

/** Runs a command to its end, and kills it when its time is up. */
export const shell: Tool<ShellInput> = {
  name: "shell",
  description: `${SHELL_TEXT.what} Default timeout 120 seconds, at most 3600. ${SHELL_TEXT.cut}`,
  permission: "exec",
  inputSchema: {
    type: "object",
    properties: {
      // For who watches: nothing goes by it, and where the user is asked, the command itself is shown.
      description: {
        type: "string",
        description:
          'What the command is for, shown to the user as its title. Write it in the language of the user\'s messages, whatever the project is written in: "Run the tests of the parser", or "运行解析器的测试" to a user who writes Chinese. A few plain words that say what they get from it. No flags, no paths, not the command again. Give it with every command.',
      },
      command: { type: "string" },
      timeout_seconds: { type: "integer", minimum: 1, maximum: 3600, description: "Default 120." },
    },
    required: ["command"],
  },
  async run({ command, timeout_seconds = 120 }, { exec, signal, output }) {
    return shellResult(
      await exec.exec(command, { timeoutMs: timeout_seconds * 1000, signal, ...(output ? { onOutput: output } : {}) }),
      timeout_seconds,
    );
  },
};
