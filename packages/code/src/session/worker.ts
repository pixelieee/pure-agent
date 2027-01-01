// One task of a swarm worker: a `pure --rpc --worker` child process that loads the worker's session log, does the
// task, saves the log and exits. The swarm (swarm.ts) starts one per task, so a follow-up is a new process on the
// same log. Everything read from the child is checked here.
import { spawn } from "node:child_process";
import type { ChildStop, Envelope, Usage, UsageOrigin } from "@pure-agent/core";
import { jsonLine, readLines } from "../common/json-lines.js";
import { refusesPrompt, settlesSteer } from "../common/steers.js";

/** A message to a worker at work, from the lead or from the user. */
export interface WorkerMessage {
  text: string;
  byUser: boolean;
}

/** How a worker's task ended. */
export interface WorkerEnd {
  stop: ChildStop;
  /** The text of its last message that had any. */
  text: string;
  turns: number;
  usage: Usage;
  /** What gave its last answer, and when the task ended; empty when there was none. */
  origin: UsageOrigin;
  /** With stop "error": why. */
  error?: string;
  /** Messages sent while it worked that it ended without reading. */
  unread: WorkerMessage[];
  /** Messages sent while it worked that a hook refused. */
  refused: WorkerMessage[];
  /** A hook refused the task itself, with what was added to it. */
  taskRefused: boolean;
  /** Its log has the task: a process that dies before that has read nothing. */
  started: boolean;
  /** It read a message of the lead while it worked. */
  heardLead: boolean;
}

export interface WorkerProcess {
  /** Add a message at the worker's next turn. */
  steer(message: WorkerMessage): void;
  /** Answer one of its approval requests. */
  approve(id: string, allow: boolean, reason?: string): void;
  /** Stop its task; the process saves its log and exits, or is killed after 8 seconds. */
  stop(): void;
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
/** Longer than a command gets to stop (5 s), so that it is not left behind; core waits 10 s for all workers. */
const GRACE = 8_000;
/** For the hooks at its session's end, after its task. */
const EXIT = 120_000;

const zero = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

/** Whether an event of the child has the ids and the usage that are read from it. A line without an event passes. */
function complete(event: unknown): boolean {
  const e = event as
    | { type?: unknown; id?: unknown; message?: { content?: unknown; usage?: unknown } | null; usage?: unknown; denied?: unknown }
    | null
    | undefined;
  const named = (list: unknown, every: (item: { type?: unknown }) => boolean) =>
    Array.isArray(list) && list.every((i) => i && typeof i === "object" && (!every(i) || typeof i.id === "string"));
  switch (e?.type) {
    case "tool_call":
    case "tool_output":
    case "tool_result":
    case "approval_request":
    case "approval":
    case "question_request":
      return typeof e.id === "string";
    case "model_response":
      return !!e.message?.usage && typeof e.message.usage === "object" && named(e.message.content, (b) => b.type === "tool_use");
    case "done":
      return !!e.usage && typeof e.usage === "object" && (e.denied === undefined || named(e.denied, () => true));
    default:
      return true;
  }
}

/** Which provider and model gave an answer, as far as the child says it. */
function originOf(e: { provider?: unknown; message: { model?: unknown } }): Omit<UsageOrigin, "time"> {
  const { provider } = e;
  const { model } = e.message;
  return { ...(typeof provider === "string" ? { provider } : {}), ...(typeof model === "string" ? { model } : {}) };
}

/** Start a worker on a task. */
export function startWorker(o: WorkerStart): WorkerProcess {
  // Detached, or it would be killed along with this process (Windows) or get its Ctrl+C (POSIX). On its own it sees
  // its input close, stops the command it runs, and saves.
  const child = spawn(o.command, o.args, { detached: true, windowsHide: true, env: o.env, stdio: ["pipe", "pipe", "pipe"] });
  /** Messages sent and not yet seen in the child's log, oldest first. */
  const unread: WorkerMessage[] = [];
  let heardLead = false;
  const refused: WorkerMessage[] = [];
  let taskRefused = false;
  let started = false;
  let done: Pick<WorkerEnd, "stop" | "text" | "turns" | "usage"> | undefined;
  let error: string | undefined;
  let stderr = "";
  let turns = 0;
  let said = "";
  let last: Omit<UsageOrigin, "time"> | undefined;
  const spent = zero();
  let killer: NodeJS.Timeout | undefined;
  let stopping = false;

  const write = (msg: object) => {
    if (child.stdin.writable) child.stdin.write(jsonLine(msg));
  };
  const killIn = (ms: number) => {
    clearTimeout(killer);
    killer = setTimeout(() => child.kill("SIGKILL"), ms);
  };
  const stop = () => {
    if (stopping) return;
    stopping = true;
    write({ type: "interrupt" });
    child.stdin.end();
    killIn(GRACE);
  };
  const event = (env: Envelope) => {
    const e = env.event;
    if (env.agent === CHILD_ROOT) {
      if (e.type === "user") {
        if (started && unread.shift()?.byUser === false) heardLead = true;
        started = true;
      } else if (settlesSteer(env)) {
        refused.push(...unread.splice(0, 1)); // it is not sent again
      } else if (refusesPrompt(e)) {
        taskRefused = true;
      } else if (e.type === "model_response") {
        const u = e.message.usage;
        turns++;
        last = originOf(e);
        said = e.message.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("") || said;
        spent.inputTokens += u.input_tokens;
        spent.outputTokens += u.output_tokens;
        spent.cacheReadTokens += u.cache_read_input_tokens ?? 0;
        spent.cacheWriteTokens += u.cache_creation_input_tokens ?? 0;
      } else if (e.type === "done") {
        done = { stop: e.stopReason, text: e.result, turns: e.turns, usage: e.usage };
        child.stdin.end(); // it saves its log and exits
        if (!stopping) killIn(EXIT);
      }
    }
    o.onEvent(env);
  };
  const line = (text: string) => {
    let msg: { type?: unknown; message?: unknown; retryable?: unknown; event?: { type?: unknown }; agent?: unknown };
    try {
      msg = JSON.parse(text);
    } catch {
      msg = {};
    }
    if (!msg || typeof msg !== "object" || (msg.type === undefined && msg.event === undefined) || !complete(msg.event)) {
      // An event may be lost, perhaps the last one: waiting for it could take for ever.
      error ??= "the worker wrote a line that is not an event";
      return stop();
    }
    if (typeof msg.agent === "string" && typeof msg.event?.type === "string") event(msg as unknown as Envelope);
    // A failed task says whether it may be retried. Errors about our own input lines don't, and matter only when the
    // task was refused.
    else if (msg.type === "error" && (!started || typeof msg.retryable === "boolean")) {
      error = String(msg.message);
      child.stdin.end();
    }
  };

  child.stdin.on("error", () => {}); // it exited first; `close` says how
  child.stderr.setEncoding("utf8").on("data", (d: string) => (stderr = (stderr + d).slice(-2_000)));
  const read = (async () => {
    for await (const text of readLines(child.stdout)) if (text.trim()) line(text);
  })();
  const ended = new Promise<WorkerEnd>((resolve) => {
    const settle = (why: string, clean = false) => {
      clearTimeout(killer);
      const origin = last ? { ...last, time: Date.now() } : {};
      if (done && clean && error === undefined) resolve({ ...done, origin, unread, refused, taskRefused, started, heardLead });
      else
        resolve({
          stop: "error",
          text: done?.text ?? said, // what it did is in the files, also when it could not save
          turns: done?.turns ?? turns,
          usage: done?.usage ?? spent,
          origin,
          error: error?.trim() || stderr.trim() || why,
          unread,
          refused,
          taskRefused,
          started,
          heardLead,
        });
    };
    child.once("error", (err) => settle(`cannot start the worker: ${err.message}`));
    child.once("close", (code, signal) => {
      const why = `the worker's process ended early (${signal ?? `exit ${code}`})`;
      void read.then(() => settle(why, code === 0 && !signal));
    });
  });
  write({ type: "prompt", content: o.task });

  return {
    ended,
    steer(message) {
      unread.push(message);
      // Not "prompt": one that arrives after the end must not start a task; it is left in `unread` instead.
      write({ type: "steer", content: message.text, by: message.byUser ? "user" : "lead" });
    },
    approve: (id, allow, reason) => write({ type: "approve", id, allow, ...(reason ? { reason } : {}) }),
    stop,
  };
}

/** The hook events that belong to a tool call: the `id` of their records is the call's. */
const CALL_HOOKS = new Set(["PreToolUse", "PostToolUse", "PostToolUseFailure"]);

/** An event of a worker with `prefix` before each id of a call, as core's CallIds does for a sub-agent's. */
export function prefixCallIds(prefix: string, e: Envelope["event"]): Envelope["event"] {
  switch (e.type) {
    case "tool_call":
    case "tool_output":
    case "tool_result":
    case "approval_request":
    case "approval":
    case "question_request":
      return { ...e, id: prefix + e.id };
    case "hook":
      return CALL_HOOKS.has(e.event) ? { ...e, id: prefix + e.id } : e;
    case "model_response": {
      const content = e.message.content.map((b) => (b.type === "tool_use" ? { ...b, id: prefix + b.id } : b));
      return { ...e, message: { ...e.message, content } };
    }
    case "done":
      return e.denied ? { ...e, denied: e.denied.map((d) => ({ ...d, id: prefix + d.id })) } : e;
    default:
      return e;
  }
}
