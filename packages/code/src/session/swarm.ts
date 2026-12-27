// A swarm: the session's agent leads, and workers do parts of its task side by side, each in a process of its own
// with its own saved conversation. The user turns it on (/swarm, --swarm). The lead starts workers and goes on; a
// worker's last message comes back as a notice, and the lead's run stays open while any worker is busy.
// Limits are enforced here: how many work at once, tokens for all of them, failures in a row.
import {
  ToolError,
  type Background,
  type BackgroundReport,
  type Envelope,
  type LogEvent,
  type Tool,
  type ToolCall,
  type ToolContext,
  type Usage,
} from "@pure-agent/core";
import { sameAgent, type AgentDef } from "./agents.js";
import { earlierWorkers, type PastWorkers } from "./swarm-earlier.js";
import { label, notCopied, WORKER_NAME, WorkerFiles, type Saved, type WorkerInfo } from "./swarm-files.js";
import { ChangedFiles, cantGoOn, failedWith, workerReport } from "./swarm-report.js";
import { lastTask, type ReportedTask, Told } from "./swarm-told.js";
import { Activity, silentFor } from "./worker-activity.js";
import { CHILD_ROOT, prefixCallIds, startWorker, type WorkerEnd, type WorkerMessage, type WorkerProcess, type WorkerStart } from "./worker.js";

export const SWARM_DEFAULTS = { workers: 4 } as const;
/** A worker that failed this many times in a row is not started again. */
const MAX_FAILURES = 3;
/** After this long without an event of a worker, the lead is told, once until the next event. */
const SILENCE_MS = 5 * 60_000;

/** How the notice that turns swarm mode on begins, in this and earlier versions: a log that has it had a swarm. */
export const SWARM_ON = "The user turned on swarm mode.";
/** What the model is told when a conversation that had a swarm goes on without one. */
export const SWARM_OFF =
  "Swarm mode is off now. Workers from before can't be reached, and nothing runs beside you: go by the tools and descriptions you have now.";
/** What the lead is told when the user turns the swarm on. */
export const SWARM_NOTICE = `${SWARM_ON} The agent tool now starts workers that run beside you: it returns at once, and each worker's final message reaches you later as a notice. Split the task into parts that don't depend on each other and give each to a worker; do small or tightly coupled work yourself. When you have nothing to do until a worker reports, end your turn: its report wakes you. Don't poll, sleep or repeat a worker's work. Workers share this directory, so give workers that edit at the same time different files. Check the result before you say the task is done.`;

/** Decides a worker's write or command, as the session's own calls are decided; "ask" puts it to the user. */
export type SwarmGate = (
  call: ToolCall,
  tool: Pick<Tool, "name" | "permission">,
  signal: AbortSignal,
  opts: { ask?: string; from: string },
) => boolean | "ask" | { deny: string } | Promise<boolean | "ask" | { deny: string }>;

/**
 * Why a call is asked about each time, with no "always" for it and none that covers it: a worker (`from`) starts its MCP servers
 * itself, so one can be another than the session's of that name. Undefined for any other call.
 */
export const asksEachTime = (tool: string, from?: string): string | undefined =>
  from !== undefined && tool.startsWith("mcp__") ? "a worker's MCP calls ask each time" : undefined;

export interface SwarmOptions {
  /** Where the workers' logs are kept; made when the first worker starts. */
  dir: string;
  /** The directory that the workers work in. Default: this process's. */
  cwd?: string;
  /** The workers that the conversation has in `dir` already. Default: none. */
  past?: PastWorkers;
  /** What a new worker can be, as the lead was told; the first is the default. Asked at each start. */
  offered(): readonly AgentDef[];
  /** The roles as they are now: a worker starts each of its tasks with its own role as it is then. */
  roles(): readonly AgentDef[];
  /** The process for a worker's task: `file` is its session log, `prompt` a file with its role's text. */
  launch(role: AgentDef, file: string, prompt?: string): Omit<WorkerStart, "task" | "onEvent">;
  gate: SwarmGate;
  /** Workers busy at once; a start past it is refused. Default 4. */
  workers?: number;
  /** Tokens for all workers together (input not read from the cache, and output). Default: no limit. */
  tokens?: number;
  /** Milliseconds without an event of a worker after which the lead is told. Default: 5 minutes. */
  silence?: number;
  /** A line for the user when a worker ends. */
  note?(text: string): void;
}

interface Worker extends Saved {
  failures: number;
  /** Stands before the ids of its calls here: two workers', and two tasks', can be the same. */
  prefix: string;
  process?: WorkerProcess;
  /** Turns and tokens of the task it is on. */
  now: { turns: number; usage: Usage };
  /** What the user wrote to it during this task: the lead learns of it with the report. */
  told: string[];
  changed: ChangedFiles;
  /** What it does now. */
  activity: Activity;
  /** Goes off when it was silent for long; each sign of it starts it anew. */
  silence?: NodeJS.Timeout;
  /** Its last sign, in ms since 1970. */
  sign: number;
  /** Set while it is silent for long: whether the lead has that notice, or is still to get it. */
  quiet?: "due" | "told";
  /** Approval requests that the session's rules, or the user at the line prompt, decide on. */
  deciding: Set<string>;
  /** Approval requests that wait for the user's answer from outside. */
  asked: Set<string>;
  /** It was told to stop; it reports once its process has exited. */
  stopping?: boolean;
  /** The user told it to stop, not the lead. */
  byUser?: boolean;
  /** Aborts when its process has exited: nobody needs an answer to its questions any more. */
  gone?: AbortController;
  /** The files that its process writes, when the swarm's own are others by now (see Swarm.moveTo). */
  writes?: WorkerFiles;
}

const zero = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
const add = (to: Usage, u: Usage) => {
  for (const k of Object.keys(to) as (keyof Usage)[]) to[k] += u[k];
};
const cost = (u: Usage): number => u.inputTokens + u.cacheWriteTokens + u.outputTokens;
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** The tasks that workers were given in this process, over all swarms. */
let tasks = 0;

export class Swarm implements Background {
  private readonly workers = new Map<string, Worker>();
  private readonly reports: { text: string; child?: NonNullable<BackgroundReport["children"]>[number]; of?: ReportedTask<Worker> }[] = [];
  private readonly told = new Told<Worker>();
  /** The workers that the lead has started, and whose files are not there any more. */
  private readonly lost: readonly string[] = [];
  /** The lead's run, from the last tool call: where events go and approvals come from. */
  private lead?: ToolContext;
  private readonly waiters = new Set<() => void>();
  private waiting = 0;
  private closed = false;
  private reported = true;
  /** What it keeps on disk. */
  private files: WorkerFiles;

  constructor(private readonly o: SwarmOptions) {
    this.files = new WorkerFiles(o.dir);
    if (!o.past) return;
    for (const s of this.files.load(o.past)) this.add(s);
    this.lost = o.past.started.filter((name) => WORKER_NAME.test(name) && !this.workers.has(name));
  }

  /** The files that have the worker `name` as it is now: those that its process writes, while it is at work. */
  filesOf(name: string): WorkerFiles {
    return this.workers.get(name)?.writes ?? this.files;
  }

  /** The conversation goes on elsewhere, and `files` has a copy of each worker. One at work is copied again when it ends. */
  moveTo(files: WorkerFiles): void {
    for (const w of this.workers.values()) if (w.process) w.writes ??= this.files;
    this.files = files;
  }

  /** A worker that does nothing yet. */
  private add(info: Saved): Worker {
    const w: Worker = {
      ...info,
      failures: 0,
      prefix: "",
      now: { turns: 0, usage: zero() },
      told: [],
      changed: new ChangedFiles(this.o.cwd),
      activity: new Activity(),
      sign: 0,
      deciding: new Set(),
      asked: new Set(),
    };
    this.workers.set(w.name, w);
    return w;
  }

  /** The workers, in the order they were started. */
  list(): WorkerInfo[] {
    return [...this.workers.values()].map(({ name, role, title, state, began, ended, activity, tasks, turns, usage, now }) => {
      const all = { ...usage };
      add(all, now.usage);
      const working = state === "working";
      return {
        name,
        role,
        ...(title ? { title } : {}),
        state,
        began,
        ...(ended !== undefined && !working ? { ended } : {}),
        ...(working ? activity.now() : {}),
        tasks,
        turns: turns + now.turns,
        usage: all,
      };
    });
  }

  /** The workers, if any ended a task since the last call: for the summary under the lead's finished task. */
  summary(): WorkerInfo[] {
    const news = !this.reported;
    this.reported = true;
    return news ? this.list() : [];
  }

  /** The busy workers while the lead has nothing to do but wait for them; otherwise empty. */
  get awaited(): string[] {
    return this.waiting ? this.busy().map((w) => w.name) : [];
  }

  /** Whether any worker is at work. */
  get active(): boolean {
    return this.busy().length > 0;
  }

  private busy(): Worker[] {
    return [...this.workers.values()].filter((w) => w.state === "working");
  }

  // ---------- Background: what the lead's run asks ----------

  take(): BackgroundReport | undefined {
    if (!this.due) return undefined;
    const got = this.reports.splice(0);
    const quiet = [...this.workers.values()].filter((w) => w.quiet === "due");
    for (const w of quiet) w.quiet = "told";
    const content = [...got.map((r) => r.text), ...quiet.map((w) => silentFor(w.name, w.sign, w.activity.now()))].join("\n\n");
    const tasks = got.flatMap((r) => r.of ?? []);
    this.told.took(content, tasks);
    return { content, source: "swarm", children: got.flatMap((r) => (r.child ? [r.child] : [])) };
  }

  /** Whether there is something for the lead. */
  private get due(): boolean {
    return this.reports.length > 0 || [...this.workers.values()].some((w) => w.quiet === "due");
  }

  /** The lead's log was saved as `log`: a later session need not repeat the reports in it. */
  saved(log: readonly LogEvent[]): void {
    for (const w of this.told.saved(log)) this.files.save(w);
  }

  async wait(signal: AbortSignal): Promise<boolean> {
    this.waiting++;
    try {
      while (!this.due && this.busy().length && !signal.aborted) await this.change(signal);
      return this.due;
    } finally {
      this.waiting--;
    }
  }

  private change(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const go = () => {
        this.waiters.delete(go);
        signal.removeEventListener("abort", go);
        resolve();
      };
      this.waiters.add(go);
      signal.addEventListener("abort", go, { once: true });
    });
  }

  /** The lead's run ends: whoever still works is stopped, since nobody would read the result or answer for them. */
  async stop(): Promise<void> {
    const running = [...this.workers.values()].flatMap((w) => (w.process ? [w.process.ended] : []));
    this.halt();
    await Promise.all(running);
  }

  private halt(workers: Iterable<Worker> = this.workers.values()): void {
    for (const w of workers) {
      if (!w.process) continue;
      w.stopping = true;
      w.quiet = undefined;
      w.process.stop();
    }
  }

  // ---------- what the tools do ----------

  /** Start a new worker on a task. `title`: a few words on it, for the user. */
  start(name: string, task: string, role: string | undefined, ctx: ToolContext, title?: string): string {
    if (!WORKER_NAME.test(name)) throw new ToolError("A worker's name is lowercase letters, digits, - and _, at most 32 characters.");
    if (this.workers.has(name)) throw new ToolError(`There is a worker ${name} already. Use send for a follow-up, or another name.`);
    const roles = this.o.offered();
    const def = role === undefined ? roles[0]! : roles.find((r) => r.name === role);
    if (!def) throw new ToolError(`No role named ${role}. Roles: ${roles.map((r) => r.name).join(", ")}`);
    if (!task.trim()) throw new ToolError("The task is empty: say what the worker is to do.");
    // Its record is damaged or missing: a new worker must not go on with that conversation.
    if (this.files.has(name)) throw new ToolError(`An earlier worker was named ${name}. Use another name.`);
    this.checkRoom();
    this.bind(ctx);
    const short = label(title ?? "");
    const w = this.add({
      name,
      role: def.name,
      roleFile: def.file,
      ...(short ? { title: short } : {}),
      state: "done",
      began: 0,
      tasks: 0,
      turns: 0,
      usage: zero(),
    });
    try {
      this.run(w, task);
    } catch (err) {
      this.workers.delete(name);
      throw err;
    }
    return `Started ${name} (${def.name}). Its final message will reach you as a notice.`;
  }

  /** A message to a worker: added to its task while it works, else a new task on its conversation. */
  send(name: string, message: string, ctx: ToolContext): string {
    const w = this.find(name);
    if (!message.trim()) throw new ToolError("The message is empty.");
    this.bind(ctx);
    if (w.process) {
      this.steer(w, { text: message, byUser: false });
      return `Sent. ${name} reads it at its next step.`;
    }
    if (w.failures >= MAX_FAILURES)
      throw new ToolError(
        `${name} failed ${MAX_FAILURES} times in a row, so it is not started again. Do the work yourself, or start another worker.`,
      );
    this.checkRoom();
    const kept = this.files.has(name);
    this.run(w, message);
    if (!kept) return `Sent, but ${name}'s earlier conversation is lost: it knows only this message. Its final message will reach you as a notice.`;
    return `Sent. ${name} goes on from its earlier work; its final message will reach you as a notice.`;
  }

  private steer(w: Worker, message: WorkerMessage): void {
    if (w.stopping) throw new ToolError(`${w.name} is being stopped. Send this again once its notice has come.`);
    w.process!.steer(message);
  }

  /** A message from the user to a worker at work. Only the lead gives new tasks: it has to be there for their reports. */
  tell(name: string, message: string): void {
    const w = this.find(name);
    if (!w.process) throw new ToolError(`${name} is not working. Ask the agent to go on with it.`);
    this.steer(w, { text: message, byUser: true });
    w.told.push(message);
  }

  /** Stop a worker's task. Its conversation is kept. `byUser`: the lead's report says so, or it might start it again. */
  async stopWorker(name: string, byUser = false): Promise<string> {
    const w = this.find(name);
    if (!w.process) return `${name} was not working.`;
    w.byUser ||= byUser;
    const { ended } = w.process;
    this.halt([w]);
    await ended;
    return `Stopped ${name}. Its conversation is kept: send starts it again.`;
  }

  /** Stop everyone and wait until the processes have exited. No worker starts after it. */
  async close(): Promise<void> {
    this.closed = true;
    await this.stop();
  }

  private find(name: string): Worker {
    const w = this.workers.get(name);
    if (w) return w;
    const names = [...this.workers.keys()];
    throw new ToolError(`No worker named ${name}. ${names.length ? `Workers: ${names.join(", ")}` : "None has been started."}`);
  }

  private get spent(): number {
    return this.list().reduce((n, w) => n + cost(w.usage), 0);
  }

  private get overBudget(): boolean {
    return this.o.tokens !== undefined && this.spent >= this.o.tokens;
  }

  /** Refuse a start past a limit. Not queued: the lead decides what to do instead. */
  private checkRoom(): void {
    if (this.closed) throw new ToolError("The swarm is closed.");
    if (this.overBudget) throw new ToolError(`The swarm's budget of ${this.o.tokens} tokens is used up. Finish with what you have.`);
    const max = this.o.workers ?? SWARM_DEFAULTS.workers;
    const busy = [...this.workers.values()].filter((w) => w.process);
    if (busy.length >= max) {
      const who = `${plural(max, "worker")} ${max === 1 ? "is" : "are"} busy (${busy.map((w) => w.name).join(", ")})`;
      throw new ToolError(`${who}, the most at once. Wait for one to finish: end your turn.`);
    }
  }

  /** Follow the run a tool call came from: its stream takes the workers' events, its inputs answer their approvals. */
  private bind(ctx: ToolContext): void {
    if (this.lead?.signal === ctx.signal) return;
    this.lead = ctx;
    ctx.attach((input) => {
      if (input.type !== "approve") return;
      for (const w of this.workers.values()) {
        if (!w.asked.delete(input.id)) continue;
        this.sign(w);
        w.process?.approve(input.id.slice(w.prefix.length), input.allow === true, input.reason);
      }
    });
  }

  private emit(w: Worker, event: Envelope["event"], below = ""): void {
    this.lead?.emit({ seq: 0, agent: `${this.lead.agent}/${w.name}${below}`, time: Date.now(), event });
  }

  // ---------- a worker's process ----------

  private run(w: Worker, task: string): void {
    const roles = this.o.roles();
    const role = roles.find((r) => sameAgent(r, { name: w.role, file: w.roleFile }));
    if (!role) {
      const named = roles.find((r) => r.name === w.role);
      // Before the file was saved with a worker, only its name was: whose role that is can't be told any more.
      const how = !named ? "is gone" : named.file && !w.roleFile ? "was saved by an earlier version of pure, without its file" : "is another one now";
      throw new ToolError(`${w.name}'s role ${w.role} ${how}. Start another worker.`);
    }
    this.files.check(w.name);
    // By its conversation: a task that ended before its first save is not in it.
    const number = (this.files.tasks(w.name) ?? w.tasks) + 1;
    this.files.make();
    const prompt = role.prompt ? this.files.writePrompt(w.name, role.prompt) : undefined;
    const process = startWorker({ ...this.o.launch(role, this.files.file(w.name, "jsonl"), prompt), task, onEvent: (env) => this.event(w, env) });
    w.process = process;
    w.prefix = `${w.name}#${++tasks}#`;
    w.state = "working";
    w.began = Date.now();
    w.ended = undefined;
    w.stopping = false;
    w.byUser = false;
    w.gone = new AbortController();
    w.activity = new Activity();
    w.silence = setTimeout(() => this.silent(w), this.o.silence ?? SILENCE_MS).unref();
    this.sign(w);
    w.tasks = number;
    if (w.reported !== undefined) w.reported = Math.min(w.reported, w.tasks - 1);
    w.now = { turns: 0, usage: zero() };
    w.changed = new ChangedFiles(this.o.cwd);
    this.files.save(w);
    const { role: as, title } = w;
    this.emit(w, { type: "subagent_start", path: `${this.lead?.agent}/${w.name}`, depth: 1, role: as, ...(title ? { title } : {}) });
    void process.ended.then((end) => this.ended(w, end));
  }

  private event(w: Worker, env: Envelope): void {
    const e = prefixCallIds(w.prefix, env.event);
    this.sign(w);
    w.activity.see(e);
    w.changed.see(e);
    if (e.type === "model_response") {
      const u = e.message.usage;
      if (env.agent === CHILD_ROOT) w.now.turns++;
      add(w.now.usage, {
        inputTokens: u.input_tokens,
        outputTokens: u.output_tokens,
        cacheReadTokens: u.cache_read_input_tokens ?? 0,
        cacheWriteTokens: u.cache_creation_input_tokens ?? 0,
      });
      if (this.overBudget) this.halt();
    }
    if (e.type === "approval_request") return void this.decide(w, e, env.agent.slice(CHILD_ROOT.length));
    this.emit(w, e, env.agent.slice(CHILD_ROOT.length));
  }

  /**
   * The worker goes on: its silence counts from now, and what the lead was to hear of it is out of date. This can't take
   * from the lead what wait() promised: the run calls take() before any other event.
   */
  private sign(w: Worker): void {
    w.sign = Date.now();
    w.quiet = undefined;
    w.silence?.refresh();
  }

  /** Nothing came from a worker for long: the lead decides whether that is right. One that waits for an answer is not stuck. */
  private silent(w: Worker): void {
    if (w.stopping) return;
    if (w.asked.size || w.deciding.size) return void w.silence?.refresh();
    w.quiet = "due";
    this.wake();
  }

  private wake(): void {
    for (const go of [...this.waiters]) go();
  }

  /** A worker's write or command: the session's own rules first, then the user. */
  private async decide(w: Worker, e: Extract<Envelope["event"], { type: "approval_request" }>, below: string): Promise<void> {
    const id = e.id.slice(w.prefix.length);
    const process = w.process;
    // A question on screen goes when the worker does: its answer would allow nothing, or something else.
    const signal = AbortSignal.any([this.lead!.signal, w.gone!.signal]);
    let answer: Awaited<ReturnType<SwarmGate>>;
    w.deciding.add(e.id);
    try {
      const tool = { name: e.name, permission: e.permission };
      const opts = { ...(e.reason ? { ask: e.reason } : {}), from: w.name };
      answer = await this.o.gate({ id: e.id, name: e.name, input: e.input }, tool, signal, opts);
    } catch {
      answer = false;
    }
    w.deciding.delete(e.id);
    if (w.process !== process) return;
    this.sign(w);
    if (answer === "ask") {
      w.asked.add(e.id);
      const reason = e.reason ?? asksEachTime(e.name, w.name);
      this.emit(w, reason ? { ...e, reason } : e, below);
    } else if (typeof answer === "object") process?.approve(id, false, answer.deny);
    else process?.approve(id, answer);
  }

  private ended(w: Worker, end: WorkerEnd): void {
    w.process = undefined;
    clearTimeout(w.silence);
    w.quiet = undefined;
    w.gone?.abort();
    // A killed process did not say its requests are over: take them off the screen.
    for (const id of w.asked) this.emit(w, { type: "approval", id, allow: false, reason: "The worker ended." });
    w.asked.clear();
    w.deciding.clear();
    add(w.usage, end.usage);
    w.turns += end.turns;
    w.now = { turns: 0, usage: zero() };
    // One that finished just before it was told to stop has finished.
    const stopped = end.stop !== "end_turn" && (w.stopping === true || end.stop === "interrupted");
    w.failures = end.stop === "error" && !stopped ? w.failures + 1 : 0;
    w.state = stopped ? "stopped" : end.stop === "error" ? "failed" : "done";
    w.ended = Date.now();
    this.reported = false;
    if (w.writes)
      try {
        this.files.copy(w.writes, w.name);
      } catch (err) {
        this.o.note?.(notCopied(w.name, err));
      }
    w.writes = undefined;
    this.files.save(w);
    this.emit(w, {
      type: "subagent_end",
      path: `${this.lead?.agent}/${w.name}`,
      stopReason: stopped ? "interrupted" : end.stop,
      usage: end.usage,
      ...(end.error ? { error: end.error } : {}),
    });
    const how = stopped
      ? this.overBudget
        ? "was stopped: the swarm's token budget is used up"
        : w.byUser
          ? "was stopped by the user"
          : "was stopped"
      : end.stop === "error"
        ? failedWith(end.error ?? "")
        : end.stop === "end_turn"
          ? "finished"
          : `stopped before it finished (${end.stop})`;
    const head = `Worker ${w.name} ${how} (${plural(end.turns, "turn")}).`;
    // A message that came as it was finishing: go on with it from the saved conversation.
    const goOn = end.unread.length > 0 && end.stop === "end_turn" && !w.stopping && !this.lead?.signal.aborted && !this.closed && !this.overBudget;
    // What the user wrote and it goes on with stays in `told`, for the report of that task.
    const later = goOn ? end.unread.filter((m) => m.byUser).length : 0;
    this.reports.push({
      text: workerReport(w.name, head, end, w.changed, w.told.splice(0, w.told.length - later), goOn),
      child: {
        path: `${this.lead?.agent}/${w.name}`,
        usage: end.usage,
        stopReason: stopped ? "interrupted" : end.stop,
        ...(end.error ? { error: end.error } : {}),
        ...end.origin,
      },
      of: lastTask(w),
    });
    this.o.note?.(head);
    if (goOn)
      try {
        this.run(w, end.unread.map((m) => m.text).join("\n\n"));
      } catch (err) {
        this.reports.push({ text: cantGoOn(w.name, end.unread, w.told.splice(0), (err as Error).message) });
        w.state = "failed";
      }
    this.wake();
  }

  // ---------- from before ----------

  /** What the lead, whose log is `lead`, has to know of the workers from before when it begins with this swarm. */
  earlier(lead: readonly LogEvent[]): string | undefined {
    // Read as they are: a call that was running when pure was killed is told as such, not as one that failed.
    const idle = [...this.workers.values()].flatMap((w) => {
      const { name, state, tasks, reported } = w;
      return state === "working" ? [] : [{ worker: w, name, state, tasks, reported, read: () => this.files.log(name, true) }];
    });
    const text = earlierWorkers(idle, this.lost, lead, this.o.cwd);
    const tasks = idle.map((i) => lastTask(i.worker));
    if (text) this.told.took(text, tasks);
    return text;
  }
}
