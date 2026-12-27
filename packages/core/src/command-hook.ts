// Command hooks: a hook that runs a program on this machine and speaks Claude Code's hook protocol, so hook
// scripts written for Claude Code work here. Input is JSON on stdin; the answer is the exit code plus stdout.
// Field names are Claude Code's; tool names and input keys are pure's (shell.command, edit.edits).
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { bashCommand } from "./bash-command.js";
import type { Hook, HookInput, HookResult } from "./hooks.js";
import { startOf } from "./cut.js";
import { defaultHookShell, HOOK_SHELL, hookProblem, maybeUnreadable, missingProblem, SAMPLE, unsetProblem, whatItMissed } from "./hook-shell.js";
import { findShell } from "./find-shell.js";
import { killTree, running, track } from "./process-tree.js";
import { pathOnlyEnv, resolveProgram } from "./programs.js";

const IS_WINDOWS = process.platform === "win32";
/** Bytes kept of stdout and of stderr each. */
const CAPTURE = 1024 * 1024;
/** The exit code of bash for a command that there is none of. */
const NOT_FOUND = 127;
/** The most characters of stderr that a failure quotes. */
const QUOTED = 500;

export interface CommandHookSpec {
  /** A string runs in `shell`; an array runs the program directly, without a shell: a path, or a name on PATH. */
  command: string | string[];
  /** Default: the hook input's cwd. */
  cwd?: string;
  /** Added to this process's environment. */
  env?: Record<string, string>;
  /**
   * For a string command. Default "sh". On Windows "sh" and "bash" are the bash that findShell() finds, and the default is
   * PowerShell where there is none. Without it, a command that bash would read as another one fails (hookProblem()).
   */
  shell?: "sh" | "bash" | "powershell" | "cmd";
  /** Extra stdin fields, such as Claude Code's `session_id` and `transcript_path`. */
  fields?: Record<string, unknown>;
}

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.flatMap((b) => (b?.type === "text" ? [String(b.text)] : [])).join("\n")
      : "";

/** The JSON a command reads on stdin. */
export function wireInput(input: HookInput, fields: Record<string, unknown> = {}): Record<string, unknown> {
  const nested = input.agent.includes("/");
  return {
    ...fields,
    hook_event_name: input.event === "Stop" && nested ? "SubagentStop" : input.event,
    cwd: input.cwd,
    agent_id: input.agent,
    ...(input.source ? { source: input.source } : {}),
    ...(input.prompt !== undefined ? { prompt: textOf(input.prompt) } : {}),
    ...(input.call ? { tool_name: input.call.name, tool_input: input.call.input, tool_use_id: input.call.id } : {}),
    ...(input.event === "PostToolUse" ? { tool_response: input.output ?? "" } : {}),
    ...(input.event === "PostToolUseFailure" ? { error: input.output ?? "", ...(input.refused ? { refused: input.refused } : {}) } : {}),
    ...(input.event === "Stop" ? { stop_hook_active: input.stopHookActive === true, last_assistant_message: input.lastMessage ?? "" } : {}),
    ...(input.event === "PreCompact" ? { trigger: input.trigger, custom_instructions: input.customInstructions ?? "" } : {}),
    ...(input.event === "PostCompact" ? { trigger: input.trigger, compact_summary: input.summary ?? "" } : {}),
    ...(input.reason !== undefined ? { reason: input.reason } : {}),
  };
}

const GATE = new Set(["UserPromptSubmit", "PreToolUse", "Stop", "PreCompact"]);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** What a failed command said, on one line. More than its first: PowerShell and node name the place before the problem. */
function quoted(stderr: string): string {
  const said = stderr
    .trim()
    .split(/\s*\n\s*/)
    .join(" | ");
  return said.length > QUOTED ? `${startOf(said, QUOTED)}…` : said;
}

/**
 * A command's answer as a HookResult, by Claude Code's rules:
 * - exit 2 refuses (stderr is the reason); after a tool runs, stderr goes to the model instead;
 * - any other non-zero exit is a failure of the hook;
 * - exit 0 with JSON on stdout: `decision: "block"` + `reason`, `continue: false` + `stopReason`, and
 *   `hookSpecificOutput` with `permissionDecision` ("deny", "ask"; "allow" is no opinion: hooks never approve),
 *   `permissionDecisionReason`, `updatedInput`, `additionalContext`;
 * - exit 0 with plain text: context for UserPromptSubmit and SessionStart, instructions for PreCompact, ignored
 *   otherwise.
 */
export function parseAnswer(event: HookInput["event"], code: number | null, stdout: string, stderr: string): HookResult {
  const after = event === "PostToolUse" || event === "PostToolUseFailure";
  if (code === 2) {
    const reason = stderr.trim() || "Blocked by a hook (exit code 2).";
    return GATE.has(event) ? { block: reason } : after ? { context: reason } : undefined;
  }
  if (code !== 0) {
    const said = quoted(stderr);
    throw new Error(`exited with code ${code ?? "(killed)"}${said ? `: ${said}` : ""}`);
  }
  const out = stdout.trim();
  if (!out.startsWith("{"))
    return out && (event === "UserPromptSubmit" || event === "SessionStart" || event === "PreCompact") ? { context: out } : undefined;
  let j: Record<string, unknown>;
  try {
    j = JSON.parse(out);
  } catch {
    throw new Error("printed output that starts with { but is not JSON");
  }
  const specific = (j.hookSpecificOutput && typeof j.hookSpecificOutput === "object" ? j.hookSpecificOutput : {}) as Record<string, unknown>;
  const r: NonNullable<Exclude<HookResult, void>> = {};
  const context = str(specific.additionalContext);
  if (context) r.context = context;
  if (j.decision === "block") {
    const reason = str(j.reason) ?? "Blocked by a hook.";
    if (GATE.has(event)) r.block = reason;
    else if (after) r.context = [r.context, reason].filter(Boolean).join("\n");
  }
  // continue: false stops the run (Claude Code: "stops processing entirely"); it does not refuse a tool call by
  // itself. Before the prompt reaches the model (UserPromptSubmit, PreCompact) the run stops by refusing it.
  if (j.continue === false) {
    const why = str(j.stopReason) ?? "Stopped by a hook.";
    if (event === "PreToolUse" || event === "PostToolUse" || event === "PostToolUseFailure") r.stop = why;
    else if (event !== "Stop" && GATE.has(event)) r.block ??= why;
  }
  if (event === "PreToolUse") {
    const why = str(specific.permissionDecisionReason) ?? str(j.reason);
    if (specific.permissionDecision === "deny") r.block ??= why ?? "Denied by a hook.";
    else if (specific.permissionDecision === "ask") r.ask = why ?? "A hook asked for approval.";
    if (specific.updatedInput !== undefined) r.input = specific.updatedInput;
  }
  return Object.keys(r).length ? r : undefined;
}

/** What a hook decided by its stdout alone; undefined when it left the call as it was. */
function decision(event: HookInput["event"], stdout: string): HookResult {
  try {
    const said = parseAnswer(event, 0, stdout, "");
    return said && (said.block ?? said.ask ?? said.stop ?? said.input) !== undefined ? said : undefined;
  } catch {
    return undefined; // cut off
  }
}

/** The program of a hook and its arguments; a command alone for bash or sh, which get it as bashCommand() says. */
function argv(spec: CommandHookSpec): [string, string[] | string] {
  if (Array.isArray(spec.command)) {
    if (!spec.command.length || typeof spec.command[0] !== "string") throw new TypeError("A command hook needs a program to run.");
    return [spec.command[0], spec.command.slice(1)];
  }
  const { shell, command } = spec;
  const problem = shell ? undefined : hookProblem(command);
  if (problem) throw new Error(problem);
  if (shell === "cmd") return ["cmd.exe", ["/d", "/s", "/c", command]];
  if (shell !== "powershell") {
    if (!IS_WINDOWS) return [shell === "bash" ? "bash" : "/bin/sh", command];
    const found = findShell();
    if (found.name === "bash") return [found.path, command];
    if (shell) throw new Error(`there is no bash for a hook with "shell": "${shell}" (Git for Windows has one)`);
  }
  return ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", command]];
}

/** Whether it runs in bash without having asked for it: a command written for another shell must not pass in silence there. */
const inBashByDefault = (spec: CommandHookSpec): boolean => typeof spec.command === "string" && !spec.shell && defaultHookShell() === "bash";

/** Run a command with JSON on stdin; resolves with its exit code and output, killing it (and its children) on abort. */
function runCommand(
  spec: CommandHookSpec,
  cwd: string,
  stdin: string,
  signal: AbortSignal,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const [cmd, args] = argv(spec);
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new Error("interrupted"));
    const env = pathOnlyEnv({ ...process.env, ...spec.env });
    let program: string;
    try {
      program = resolveProgram(cmd, { env, cwd });
    } catch (err) {
      return reject(new Error(`could not start: ${(err as Error).message}`));
    }
    const byDefault = inBashByDefault(spec);
    // -u ends the shell at a variable without a value. Set here and not as an option, it leaves the file of BASH_ENV alone.
    const call = typeof args === "string" ? bashCommand(byDefault ? `set -u; ${args}` : args, program) : { args, env: {} };
    if (byDefault) call.args.push(HOOK_SHELL);
    const child = spawn(program, call.args, {
      cwd,
      env: { ...env, ...call.env },
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const pid = child.pid;
    if (pid !== undefined) track(pid, typeof args === "string" ? program : undefined);
    let stdout = "";
    let stderr = "";
    // Decode as a stream: a multi-byte character can be split across two chunks (#116).
    const outText = new StringDecoder("utf8");
    const errText = new StringDecoder("utf8");
    const keep = (prev: string, s: string) => (prev.length >= CAPTURE ? prev : prev + s.slice(0, CAPTURE - prev.length));
    child.stdout.on("data", (d: Buffer) => (stdout = keep(stdout, outText.write(d))));
    child.stderr.on("data", (d: Buffer) => (stderr = keep(stderr, errText.write(d))));
    child.stdin.on("error", () => {}); // a hook that doesn't read its input
    child.stdin.end(stdin);
    let done = false;
    const finish = (err: Error | null, code: number | null = null) => {
      if (done) return;
      done = true;
      signal.removeEventListener("abort", onAbort);
      child.stdout.destroy();
      child.stderr.destroy();
      stdout = keep(stdout, outText.end());
      stderr = keep(stderr, errText.end());
      if (err) reject(err);
      else resolve({ code, stdout, stderr });
    };
    let stopping = false;
    const onAbort = () => {
      stopping = true;
      const stopped = () => finish(new Error("stopped"));
      // Only while it runs: once it has exited, its pid may be another process's.
      if (pid !== undefined && running.has(pid)) void killTree(pid, () => child.kill("SIGKILL")).then(stopped);
      else stopped();
    };
    child.on("exit", () => pid !== undefined && running.delete(pid));
    signal.addEventListener("abort", onAbort, { once: true });
    child.on("error", (err) => finish(new Error(`could not start: ${err.message}`)));
    child.on("close", (code) => stopping || finish(null, code));
  });
}

/** Whether bash can read a command. It does not run it. */
const readable = async (command: string, cwd: string, signal: AbortSignal): Promise<boolean> =>
  (await runCommand({ command: [findShell().path, "-n"] }, cwd, `${command}\n`, signal)).code === 0;

/**
 * A hook that runs a command and speaks Claude Code's hook protocol. Use it as a Hook's `run`:
 * `{ event: "PreToolUse", matcher: "shell", run: commandHook({ command: "./check.sh" }) }`.
 */
export function commandHook(spec: CommandHookSpec): Hook["run"] {
  if (Array.isArray(spec.command)) argv(spec); // a bad spec fails when the hook is made, not when it first fires
  return async (input, signal) => {
    const cwd = spec.cwd ?? input.cwd;
    const { code, stdout, stderr } = await runCommand(spec, cwd, JSON.stringify(wireInput(input, spec.fields)), signal);
    const answer = () => parseAnswer(input.event, code, stdout, stderr);
    if (!inBashByDefault(spec)) return answer();
    if (code === 0 && stderr.length >= CAPTURE) {
      const said = decision(input.event, stdout);
      if (said) return said;
      throw new Error('it wrote more to stderr than pure keeps, so whether bash ran all of it can\'t be told: write less, or add "shell": "bash"');
    }
    if (!stderr.includes(`${HOOK_SHELL}: `)) return answer();
    if (maybeUnreadable(code, stderr) && !(await readable(spec.command as string, cwd, signal)))
      throw new Error(`bash can't read this command; one written for PowerShell needs "shell": "powershell": ${quoted(stderr)}`);
    if (code === 2) return answer();
    const sample = await runCommand({ command: SAMPLE, ...(spec.env ? { env: spec.env } : {}) }, cwd, "", signal);
    const { variable, command } = whatItMissed(spec.command as string, stderr, sample.stderr);
    if (variable === undefined && (command === undefined || (code !== 0 && code !== NOT_FOUND))) return answer();
    // What it did decide holds. When bash ended there, a check behind it may not have run: then only a refusal does.
    const said = decision(input.event, stdout);
    if (said && code === 0) return said;
    if (said?.block !== undefined || said?.stop !== undefined) {
      const { input: _input, ask: _ask, ...refusal } = said;
      return refusal;
    }
    throw new Error(variable !== undefined ? unsetProblem(variable) : missingProblem(command!));
  };
}
