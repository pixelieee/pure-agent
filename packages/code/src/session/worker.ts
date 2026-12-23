// One task of a team worker: a `pure --rpc --worker` child process that loads the worker's session log, does the
// task, saves the log and exits. The team (team.ts) starts one per task, so a follow-up is a new process on the
// same log. Everything read from the child is checked here.
import { spawn } from "node:child_process";
import readline from "node:readline";
import type { ChildStop, Envelope, Usage } from "@pure-agent/core";

/** How a worker's task ended. */
export interface WorkerEnd {
  stop: ChildStop;
  /** The text of its last message. */
  text: string;
  turns: number;
  usage: Usage;
  /** With stop "error": why. */
  error?: string;
  /** Messages sent while it worked that it ended without reading. */
  unread: string[];
}

export interface WorkerProcess {
  /** Add a message at the worker's next turn. */
  steer(text: string): void;
  /** Answer one of its approval requests. */
  approve(id: string, allow: boolean, reason?: string): void;
  /** Stop its task; the process saves its log and exits, or is killed after `grace` milliseconds. */
  stop(grace?: number): void;
  /** Settles once the process has exited; never rejects. */
  readonly ended: Promise<WorkerEnd>;
}

export interface WorkerStart {
  command: string;
  args: string[];
  env: Record<string, string | undefined>;
  task: string;
  /** Each event of the task, as the child numbered and named it. */
  onEvent(env: Envelope): void;
}

/** The agent's name in the child, which its events carry. */
export const CHILD_ROOT = "agent";
const GRACE = 10_000;

const zero = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

/** Start a worker on a task. */
export function startWorker(o: WorkerStart): WorkerProcess {
  const child = spawn(o.command, o.args, { windowsHide: true, env: o.env, stdio: ["pipe", "pipe", "pipe"] });
  /** Messages sent and not yet seen in the child's log, oldest first. */
  const unread: string[] = [];
  let started = false;
  let done: Pick<WorkerEnd, "stop" | "text" | "turns" | "usage"> | undefined;
  let error: string | undefined;
  let stderr = "";
  let turns = 0;
  const spent = zero();
  let killer: NodeJS.Timeout | undefined;

  const write = (msg: object) => {
    if (child.stdin.writable) child.stdin.write(`${JSON.stringify(msg)}\n`);
  };
  const event = (env: Envelope) => {
    const e = env.event;
    if (env.agent === CHILD_ROOT) {
      if (e.type === "user") {
        if (started) unread.shift();
        started = true;
      } else if (e.type === "model_response") {
        const u = e.message.usage;
        turns++;
        spent.inputTokens += u.input_tokens;
        spent.outputTokens += u.output_tokens;
        spent.cacheReadTokens += u.cache_read_input_tokens ?? 0;
        spent.cacheWriteTokens += u.cache_creation_input_tokens ?? 0;
      } else if (e.type === "done") {
        done = { stop: e.stopReason, text: e.result, turns: e.turns, usage: e.usage };
        child.stdin.end(); // it saves its log and exits
      }
    }
    o.onEvent(env);
  };
  const line = (text: string) => {
    let msg: { type?: unknown; message?: unknown; retryable?: unknown; event?: { type?: unknown }; agent?: unknown };
    try {
      msg = JSON.parse(text);
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (typeof msg.agent === "string" && typeof msg.event?.type === "string") event(msg as unknown as Envelope);
    // A failed task says whether it may be retried; errors about our own input lines don't.
    else if (msg.type === "error" && typeof msg.retryable === "boolean") {
      error = String(msg.message);
      child.stdin.end();
    }
  };

  child.stdin.on("error", () => {}); // it exited first; `close` says how
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr = (stderr + d).slice(-2_000)));
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY });
  lines.on("line", line);
  const read = new Promise<void>((resolve) => lines.once("close", resolve));
  const ended = new Promise<WorkerEnd>((resolve) => {
    const settle = (why: string) => {
      clearTimeout(killer);
      if (done) resolve({ ...done, unread });
      else resolve({ stop: "error", text: "", turns, usage: spent, error: error ?? (stderr.trim() || why), unread });
    };
    child.once("error", (err) => settle(`cannot start the worker: ${err.message}`));
    child.once("close", (code, signal) => void read.then(() => settle(`the worker's process ended early (${signal ?? `exit ${code}`})`)));
  });
  write({ type: "prompt", content: o.task });

  return {
    ended,
    steer(text) {
      unread.push(text);
      // Not "prompt": one that arrives after the end must not start a task; it is left in `unread` instead.
      write({ type: "steer", content: text });
    },
    approve: (id, allow, reason) => write({ type: "approve", id, allow, ...(reason ? { reason } : {}) }),
    stop(grace = GRACE) {
      if (killer) return;
      write({ type: "interrupt" });
      child.stdin.end();
      killer = setTimeout(() => child.kill("SIGKILL"), grace);
    },
  };
}
