// A swarm: the session's agent leads, and workers do parts of its task side by side, each in a process of its own
// with its own saved conversation. The user turns it on (/swarm, --swarm). The lead starts workers and goes on; a
// worker's last message comes back as a notice, and the lead's run stays open while any worker is busy.
// Limits are enforced here: how many work at once, tokens for all of them, failures in a row.
import { ToolError, type Background, type BackgroundReport, type Envelope, type LogEvent, type ToolContext, usageOf } from "@pure-agent/core";
import { plural } from "../common/plural.js";
import { refusesPrompt } from "../common/steers.js";
import { childOf, queuedEvent, startEvent } from "./swarm-events.js";
import { earlierWorkers, lastTaskOf, saidIn } from "./swarm-earlier.js";
import { label, notCopied, WORKER_NAME, WorkerFiles, type Saved, type WorkerInfo } from "./swarm-files.js";
import { asksEachTime, MAX_FAILURES, SWARM_DEFAULTS, type SwarmGate, type SwarmOptions } from "./swarm-options.js";
import { brokenBy, MAX_QUEUED, nothingOf, notStarted, type Outcome, type Waiting, type Work, withResults } from "./swarm-queue.js";
import { ChangedFiles, cantGoOn, howEnded, partOf, sentAnew, workerReport } from "./swarm-report.js";
import { retellTeam, writeTeam } from "./swarm-team.js";
import { cutShort, endEvent, givenBack, leftover, userAdds, withoutAdded } from "./swarm-unread.js";
import { lastTask, type ReportedTask, Told } from "./swarm-told.js";
import { Wakeups } from "./swarm-wake.js";
import { add, cost, infoOf, newWorker, roleOf, type Worker, zero } from "./swarm-worker.js";
import { inGit, releaseAll, startIn, Worktree } from "./swarm-worktree.js";
import { Activity, silentFor } from "./worker-activity.js";
import { CHILD_ROOT, prefixCallIds, startWorker, type WorkerEnd, type WorkerMessage } from "./worker.js";

/** After this long without an event of a worker, the lead is told, once until the next event. */
const SILENCE_MS = 5 * 60_000;

/** The tasks that workers were given in this process, over all swarms. */
let tasks = 0;

export class Swarm implements Background {
  private readonly workers = new Map<string, Worker>();
  /** `held`: a worker that starts next gets it, so the lead is not woken for it. */
  private readonly reports: { text: string; held?: boolean; child?: NonNullable<BackgroundReport["children"]>[number]; of?: ReportedTask<Worker> }[] =
    [];
  /** Those that wait, the longest first. */
  private queue: Worker[] = [];
  private readonly told = new Told<Worker>();
  /** The workers that the lead has started, and whose files are not there any more. */
  private readonly lost: readonly string[] = [];
  /** The lead's run, from the last tool call: where events go and approvals come from. */
  private lead?: ToolContext;
  private readonly wakeups = new Wakeups();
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
    const w = newWorker(info, this.o.cwd, Worktree.saved(info, this.cwd, this.o.worktrees));
    this.workers.set(w.name, w);
    return w;
  }

  private get cwd(): string {
    return this.o.cwd ?? process.cwd();
  }

  /** The directory of a worker that has its own worktree. */
  readonly worktreeOf = (name: string): string | undefined => this.workers.get(name)?.tree?.cwd;

  /** Whether a worker can have its own worktree here. */
  get hasWorktrees(): boolean {
    return this.o.worktrees !== undefined && inGit(this.cwd);
  }

  /** The workers, in the order they were started. */
  list(): WorkerInfo[] {
    return [...this.workers.values()].map(infoOf);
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

  /** Whether any worker is at work or will be. */
  get active(): boolean {
    return this.busy().length + this.queue.length > 0;
  }

  private readonly busy = (): Worker[] => [...this.workers.values()].filter((w) => w.state === "working");

  // ---------- Background: what the lead's run asks ----------

  take(): BackgroundReport | undefined {
    if (!this.due && !this.reports.length) return undefined;
    const got = this.reports.splice(0);
    const quiet = [...this.workers.values()].filter((w) => w.quiet === "due");
    for (const w of quiet) w.quiet = "told";
    const content = [...got.map((r) => r.text), ...quiet.map((w) => silentFor(w.name, w.sign, w.activity.now()))].join("\n\n");
    const tasks = got.flatMap((r) => r.of ?? []);
    this.told.took(content, tasks);
    return { content, source: "swarm", children: got.flatMap((r) => (r.child ? [r.child] : [])) };
  }

  /** Whether there is something that the lead is woken for. */
  private get due(): boolean {
    return this.reports.some((r) => !r.held || !this.active) || [...this.workers.values()].some((w) => w.quiet === "due");
  }

  /** The lead's log was saved as `log`: a later session need not repeat the reports in it. */
  saved(log: readonly LogEvent[]): void {
    for (const w of this.told.saved(log)) this.files.save(w);
  }

  async wait(signal: AbortSignal): Promise<boolean> {
    this.waiting++;
    try {
      while (!this.due && this.active && !signal.aborted) await this.wakeups.next(signal);
      return this.due;
    } finally {
      this.waiting--;
    }
  }

  /** The lead's run ends: whoever still works is stopped, since nobody would read the result or answer for them. */
  async stop(): Promise<void> {
    for (const w of this.queue) this.giveUp(w, "the task that it is a part of ended before its turn came");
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

  /**
   * Start a new worker on a task. `title`: a few words on it, for the user. `after`: the workers that have to be done first;
   * it waits for them, and for room. `own`: it gets its own worktree.
   */
  start(
    called: string,
    task: string,
    role: string | undefined,
    ctx: ToolContext,
    title?: string,
    after: readonly string[] = [],
    own = false,
  ): string {
    const name = called.toLowerCase();
    if (!WORKER_NAME.test(name)) throw new ToolError("A worker's name is lowercase letters, digits, - and _, at most 32 characters.");
    if (this.workers.has(name)) throw new ToolError(`There is a worker ${name} already. Use send for a follow-up, or another name.`);
    const roles = this.o.offered();
    const def = role === undefined ? roles[0]! : roles.find((r) => r.name === role);
    if (!def) throw new ToolError(`No role named ${role}. Roles: ${roles.map((r) => r.name).join(", ")}`);
    if (!task.trim()) throw new ToolError("The task is empty: say what the worker is to do.");
    // Its record is damaged or missing: a new worker must not go on with that conversation.
    if (this.files.has(name)) throw new ToolError(`An earlier worker was named ${name}. Use another name.`);
    this.checkOpen();
    const before = [...new Set(after.map((n) => this.find(n).name))];
    const broken = brokenBy(before, this.stateOf);
    if (broken) throw new ToolError(`${name} can't wait for that: ${broken}. Leave it out of \`after\`, or have it done first.`);
    const tree = own && this.o.worktrees ? Worktree.for(name, this.cwd, this.o.worktrees) : undefined;
    this.bind(ctx);
    const short = label(title ?? "");
    const w = this.add({
      name,
      role: def.name,
      roleFile: def.file,
      ...(short ? { title: short } : {}),
      ...(tree ? { worktree: tree.dir } : {}),
      state: "done",
      began: 0,
      tasks: 0,
      turns: 0,
      usage: zero(),
    });
    w.fresh = true;
    try {
      this.begin(w, { task, after: before });
    } catch (err) {
      this.workers.delete(name);
      throw err;
    }
    retellTeam(this.files, w, this.workers.values());
    const report = "Its final message will reach you as a notice.";
    return w.process ? `Started ${name} (${def.name}). ${report}` : `${name} (${def.name}) ${this.waitsFor(w)}. ${report}`;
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
    if (w.state === "queued") {
      this.addTo(w, message);
      return `Sent. ${name} has not begun yet, and gets it with its task.`;
    }
    if (w.failures >= MAX_FAILURES)
      throw new ToolError(
        `${name} failed ${MAX_FAILURES} times in a row, so it is not started again. Do the work yourself, or start another worker.`,
      );
    this.checkOpen();
    const kept = this.files.has(w.name);
    const { waits } = w;
    // One that never began: its task counts still, without those before it that came to nothing.
    const after = waits?.after.filter((n) => !brokenBy([n], this.stateOf)) ?? [];
    this.begin(w, { task: waits ? `${waits.task}\n\n${message}` : message, after });
    if (!w.process) return `Sent. ${name} ${this.waitsFor(w)}; its final message will reach you as a notice.`;
    if (waits) return `Started ${name} on its task, with your message. Its final message will reach you as a notice.`;
    if (!kept) return sentAnew(name, w.turns);
    return `Sent. ${name} goes on from its earlier work; its final message will reach you as a notice.`;
  }

  private steer(w: Worker, message: WorkerMessage): void {
    if (w.stopping) throw new ToolError(`${w.name} is being stopped. Send this again once its notice has come.`);
    w.process!.steer(message);
  }

  /** A message from the user to a worker at work. Only the lead gives new tasks: it has to be there for their reports. */
  tell(name: string, message: string): void {
    const w = this.find(name);
    if (w.state === "queued") this.addTo(w, userAdds(message));
    else if (!w.process) throw new ToolError(`${name} is not working. Ask the agent to go on with it.`);
    else this.steer(w, { text: message, byUser: true });
    w.told.push(message);
  }

  /** Stop a worker's task. Its conversation is kept. `byUser`: the lead's report says so, or it might start it again. */
  async stopWorker(name: string, byUser = false): Promise<string> {
    const w = this.find(name);
    if (w.state === "queued") {
      this.giveUp(w, byUser ? "the user stopped it" : "you stopped it");
      this.next();
      return `Stopped ${name} before it began.`;
    }
    if (!w.process) return `${name} was not working.`;
    w.byUser ||= byUser;
    const { ended } = w.process;
    this.halt([w]);
    await ended;
    return `Stopped ${name}. Its conversation is kept: send starts it again.`;
  }

  /** Stop everyone and wait until the processes have exited. No worker starts after it. Returns what the user has to know of the worktrees that stay. */
  async close(): Promise<string | undefined> {
    this.closed = true;
    await this.stop();
    return releaseAll(this.workers.values());
  }

  /** What a worker came to, for those that wait for it: one that hit a limit has not done its task. */
  private readonly stateOf = (name: string): Outcome => this.outcome(this.workers.get(name)!);

  private outcome(w: Worker, state = w.state): Outcome {
    return state === "done" && w.unfinished ? "unfinished" : state;
  }

  private find(name: string): Worker {
    const w = this.workers.get(name.toLowerCase());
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

  /** Refuse a start that no waiting would help. */
  private checkOpen(): void {
    if (this.closed) throw new ToolError("The swarm is closed.");
    if (this.overBudget) throw new ToolError(`The swarm's budget of ${this.o.tokens} tokens is used up. Finish with what you have.`);
  }

  private get room(): boolean {
    return [...this.workers.values()].filter((w) => w.process).length < (this.o.workers ?? SWARM_DEFAULTS.workers);
  }

  // ---------- those that wait ----------

  /** Start the worker on a task, or have it wait for its turn. */
  private begin(w: Worker, waits: Waiting): void {
    if (w.fresh) w.after = waits.after.length ? [...waits.after] : undefined;
    const ready = waits.after.every((n) => this.stateOf(n) === "done");
    if (ready && this.room) return this.runWaiting(w, waits);
    if (this.queue.length >= MAX_QUEUED) throw new ToolError(`${MAX_QUEUED} workers wait already. End your turn: the next report wakes you.`);
    if (!w.fresh) w.earlier = w.state;
    w.waits = waits;
    w.state = "queued";
    this.queue.push(w);
    this.emit(w, queuedEvent(this.pathOf(w), w, waits.after));
  }

  private runWaiting(w: Worker, { task, after }: Waiting): void {
    // A file that came while it waited is not its conversation.
    if (w.fresh && this.files.has(w.name)) throw new ToolError("there is another conversation with its name now");
    const before = after.map((n) => this.find(n)).map((b) => ({ name: b.name, works: [...b.works, this.workOf(b)] }));
    this.run(w, withResults(task, before));
  }

  /** What the worker's last task came to; undefined when its conversation can't be read. */
  private workOf(w: Worker): Work | undefined {
    const { name, said, changed } = w;
    const work = said ? { text: said.text, changed } : lastTaskOf(() => this.filesOf(name).log(name).log, w.tree?.cwd ?? this.o.cwd);
    return work && { ...work, worktree: w.worktree, how: nothingOf(this.outcome(w, w.earlier ?? w.state)) };
  }

  /** Tool `report`: the last message of a worker's task number `asked`, else of the last that ended, from the character `from`. */
  report(called: string, from = 0, asked?: number): string {
    const w = this.find(called);
    const { name, said, state } = w;
    const ended = w.process ? w.tasks - 1 : w.tasks;
    const task = asked ?? ended;
    const next = w.process ? "works" : state === "queued" ? "waits" : undefined;
    // The conversation of one at work is being written: its last saved state is read.
    const read = () => (said?.task === task ? said.text : saidIn(this.filesOf(name).log(name, true).log, task));
    return partOf({ name, task, ended, next, read }, from);
  }

  /** Whether another one builds on it that has not begun, also one that was given up: send can start that still. */
  private readonly isBuiltOn = (w: Worker): boolean => [...this.workers.values()].some((o) => o.waits?.after.includes(w.name));

  private readonly isAwaited = (w: Worker): boolean => this.queue.some((q) => q.waits!.after.includes(w.name));

  /** In the words for the lead. */
  private waitsFor(w: Worker): string {
    const after = w.waits!.after.filter((n) => this.stateOf(n) !== "done");
    return after.length
      ? `waits for ${after.join(", ")} and then starts by itself, with what they said last`
      : "starts by itself as soon as there is room";
  }

  private addTo(w: Worker, message: string): void {
    w.waits = { ...w.waits!, task: `${w.waits!.task}\n\n${message}` };
  }

  /** The worker will not begin. The lead is told, as those that wait for it will not either, unless it had done a task before. */
  private giveUp(w: Worker, why: string, blocked = false): void {
    this.queue = this.queue.filter((q) => q !== w);
    const { earlier } = w;
    w.state = earlier ?? "stopped";
    w.earlier = undefined;
    const back = w.told.splice(0);
    w.waits = earlier ? undefined : { ...w.waits!, task: withoutAdded(w.waits!.task, back) };
    this.reported = false;
    this.reports.push({ text: notStarted(w.name, why, !!earlier, blocked) });
    this.o.note?.(`Worker ${w.name} ${earlier ? "did not go on" : "was not started"}: ${why.replace(/\.$/, "")}.${givenBack(back)}`);
    this.emit(w, endEvent(this.pathOf(w), { stop: "interrupted", usage: zero() }, back));
  }

  /** Something ended: start those whose turn it is now, and give up those that can't begin any more. */
  private next(): void {
    // Giving one up can leave another without what it waits for, also one that stands before it.
    while (this.nextOne());
    this.wakeups.wake();
  }

  /** Whether one of those that wait was started or given up. */
  private nextOne(): boolean {
    if (this.closed || this.lead?.signal.aborted) return false; // stop() gives them up
    for (const w of this.queue) {
      const waits = w.waits!;
      const why = this.overBudget ? "the swarm's token budget is used up" : brokenBy(waits.after, this.stateOf);
      if (!why && !(this.room && waits.after.every((n) => this.stateOf(n) === "done"))) continue;
      if (why) this.giveUp(w, why);
      else
        try {
          this.queue = this.queue.filter((q) => q !== w);
          this.runWaiting(w, waits);
        } catch (err) {
          this.giveUp(w, (err as Error).message, true);
        }
      return true;
    }
    return false;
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

  private readonly pathOf = (w: Worker): string => `${this.lead?.agent}/${w.name}`;

  private emit(w: Worker, event: Envelope["event"], below = ""): void {
    this.lead?.emit({ seq: 0, agent: `${this.lead.agent}/${w.name}${below}`, time: Date.now(), event });
  }

  // ---------- a worker's process ----------

  private run(w: Worker, task: string): void {
    const role = roleOf(w, this.o.roles());
    this.files.check(w.name);
    // By its conversation: a task that ended before its first save is not in it.
    const number = (this.files.tasks(w.name) ?? w.tasks) + 1;
    const works = !w.fresh && this.isBuiltOn(w) ? [...w.works, this.workOf(w)] : [];
    this.files.make();
    const prompt = writeTeam(this.files, w, this.workers.values(), role.prompt);
    const { tree } = w;
    const start = () =>
      startWorker({ ...this.o.launch(role, this.files.file(w.name, "jsonl"), prompt, tree?.cwd), task, onEvent: (env) => this.event(w, env) });
    const process = tree ? startIn(tree, () => ((w.base = tree.base), this.files.save(w), start())) : start();
    w.process = process;
    w.works = works;
    w.waits = w.earlier = w.fresh = w.unfinished = undefined;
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
    w.changed = new ChangedFiles(tree?.cwd ?? this.o.cwd);
    this.files.save(w);
    this.emit(w, startEvent(this.pathOf(w), w));
    void process.ended.then((end) => this.ended(w, end));
  }

  private event(w: Worker, env: Envelope): void {
    const e = prefixCallIds(w.prefix, env.event);
    this.sign(w);
    w.activity.see(e);
    w.changed.see(e);
    if (e.type === "model_response") {
      if (env.agent === CHILD_ROOT) w.now.turns++;
      add(w.now.usage, usageOf(e.message));
      if (this.overBudget) this.halt();
    }
    if (env.agent === CHILD_ROOT && refusesPrompt(e))
      this.o.note?.(`A hook refused ${e.steer ? "a message to" : "the task of"} worker ${w.name}: ${e.block}`);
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
    this.wakeups.wake();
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
    w.said = { task: w.tasks, text: end.text };
    w.unfinished = w.state === "done" && cutShort(end, w.unfinished);
    this.reported = false;
    if (w.writes)
      try {
        this.files.copy(w.writes, w.name);
      } catch (err) {
        this.o.note?.(notCopied(w.name, err));
      }
    w.writes = undefined;
    this.files.save(w);
    const may = !w.stopping && !this.lead?.signal.aborted && !this.closed && !this.overBudget;
    const { goOn, told, later, back } = leftover(end, w.told, may);
    w.told = later;
    this.emit(w, endEvent(this.pathOf(w), stopped ? { ...end, stop: "interrupted" } : end, back));
    const by = !stopped ? undefined : this.overBudget ? "budget" : w.byUser ? "user" : "lead";
    const head = `Worker ${w.name} ${howEnded(end, by)} (${plural(end.turns, "turn")}).`;
    this.reports.push({
      text: workerReport(w.name, w.tasks, head, end, w.changed, told, goOn),
      child: childOf(this.pathOf(w), end, stopped),
      of: lastTask(w),
      held: this.stateOf(w.name) === "done" && this.isAwaited(w),
    });
    this.o.note?.(head + givenBack(back));
    if (goOn)
      try {
        const cut = w.unfinished && end.unread.every((m) => m.byUser);
        this.run(w, end.unread.map((m) => m.text).join("\n\n"));
        w.unfinished = cut;
      } catch (err) {
        const error = (err as Error).message;
        this.reports.push({ text: cantGoOn(w.name, end.unread, error) });
        w.state = "failed";
        w.told = [];
        this.o.note?.(`Worker ${w.name} did not go on: ${error}${givenBack(later)}`);
        this.emit(w, endEvent(this.pathOf(w), { stop: "error", usage: zero(), error }, later));
      }
    this.next();
  }

  // ---------- from before ----------

  /** What the lead, whose log is `lead`, has to know of the workers from before when it begins with this swarm. */
  earlier(lead: readonly LogEvent[]): string | undefined {
    // Read as they are: a call that was running when pure was killed is told as such, not as one that failed.
    const idle = [...this.workers.values()].flatMap((w) => {
      const { name, state, tasks, reported, waits } = w;
      return state === "working" || state === "queued" || waits
        ? []
        : [{ worker: w, name, state, tasks, reported, ...(w.tree?.there ? { tree: w.tree } : {}), read: () => this.files.log(name, true) }];
    });
    const text = earlierWorkers(idle, this.lost, lead, this.o.cwd);
    const tasks = idle.map((i) => lastTask(i.worker));
    if (text) this.told.took(text, tasks);
    return text;
  }
}
