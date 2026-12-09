import type { Tool } from "../types.js";
import { truncate } from "./util.js";

export const shell: Tool<{ command: string; timeout_seconds?: number }> = {
  name: "shell",
  description:
    "Run a shell command in the working directory. Returns exit code, stdout and stderr. " +
    "Commands must not wait for interactive input.",
  permission: "exec",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string" },
      timeout_seconds: { type: "integer", minimum: 1, maximum: 3600, description: "Default 120." },
    },
    required: ["command"],
  },
  async run({ command, timeout_seconds = 120 }, { exec, signal }) {
    const r = await exec.exec(command, { timeoutMs: timeout_seconds * 1000, signal });
    const killed = r.killed === "timeout" ? ` (timed out after ${timeout_seconds}s)` : r.killed ? ` (${r.killed})` : "";
    return [
      `Exit code: ${r.exitCode ?? "none"}${killed}`,
      r.stdout && `stdout:\n${truncate(r.stdout, 20_000)}`,
      r.stderr && `stderr:\n${truncate(r.stderr, 10_000)}`,
    ]
      .filter(Boolean)
      .join("\n\n");
  },
};
