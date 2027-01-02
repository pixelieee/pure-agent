// Shell commands that go on beside the agent's turns. It gives the agent its shell tools and is its background work
// (AgentOptions.background): a command's end reaches the model as a notice, and the run waits for it.
import { randomInt } from "node:crypto";
import type { Background, BackgroundReport } from "../background.js";
import { ToolError, type Executor, type LogEvent, type Tool } from "../types.js";
import { Command, type CommandInfo, type CommandSpec, type MovedBy, type StoppedBy } from "./command.js";
import { backgroundTools } from "./tools.js";
import { cutOff } from "./cut-off.js";
import { endNotice, progress, stillRunning } from "./words.js";

/** Commands that may run in the background at once. One that gets there because its time is up is not refused. */
const MAX_RUNNING = 8;
/** How long a command may run in the background, unless it is a service or its call says less. */
const LIMIT_MS = 3_600_000;
/** How long the start of a service is watched at most, and how long it has to be quiet after it printed something. */
const START_MS = 10_000;
const QUIET_MS = 1_500;
/** How long a call goes on waiting for its command when the user has written. Most commands end in this time, and need no notice then. */
const GRACE_MS = 3_000;
/** The source of its notices. */
const SOURCE = "shell";

/** What `new BackgroundCommands()` takes. */
export interface BackgroundCommandsOptions {
  /**
   * Folder for the output files, asked for when a command goes to the background and made when it is first needed. The app that
   * gives it deletes it. Left out, or undefined: no files.
   */
  dir?: () => string | undefined;
  /**
   * How long the call that starts a service waits for what it prints first, or for its end, in ms. Default 10,000. The wait is over
   * sooner when the service has printed something and then nothing for 1.5 seconds.
   */
  startMs?: number;
  /** Called when a command goes to the background, and when one that was there has ended. */
  onChange?(command: CommandInfo): void;
}

/**
 * The background commands of one conversation. Give an agent both parts: `tools` instead of `shell`, and the object as its
 * `background`. Sub-agents run their commands to the end, as nothing would take in what ends later.
 */
export class BackgroundCommands implements Background {
  /** `shell` with a `background` choice, `shell_output` and `shell_stop`. */
  readonly tools: Tool[];
  private readonly commands = new Map<string, Command>();
  private readonly waiting = new Set<() => void>();
  /** Ends the wait of each call that looks at a command. */
  private readonly looking = new Set<() => void>();
  /** The conversation is over. */
  private over = false;
  /** How long one may run in the background now at the most (endWithin), in milliseconds. */
  private most = Infinity;
  /** The user has written, and the model has not read it: no call is to hold up the next turn for long. */
  private hurry = false;

  constructor(private readonly options: BackgroundCommandsOptions = {}) {
    this.tools = backgroundTools(this);
  }

  /** The commands that are or were in the background, oldest first. */
  list(): CommandInfo[] {
    return this.background().map((c) => c.info());
  }

  /**
   * What runs now and the last lines it printed, as text for a model that is asked something beside the run (`Agent.aside`).
   * Undefined when nothing runs.
   */
  progress(): string | undefined {
    const running = [...this.commands.values()].filter((c) => !c.ended);
    return running.length ? progress(running) : undefined;
  }

  /**
   * Start a command in the foreground. `onOutput` gets what it prints while it is there.
   * @internal For the tools, as are checkRoom(), move(), untilEnd(), untilStarted() and find().
   */
  start(spec: Omit<CommandSpec, "id">, exec: Executor, onOutput?: (text: string) => void): Command {
    if (this.over) throw new ToolError("The conversation is over: no command starts any more.");
    const c = new Command({ ...spec, id: this.newId() }, exec, onOutput);
    this.commands.set(c.spec.id, c);
    void c.done.then(() => this.ended(c));
    if (this.hurry) this.moveSoon(c);
    return c;
  }

  /**
   * Throws a ToolError when as many commands run in the background as may.
   * @internal
   */
  checkRoom(): void {
    const running = this.background().filter((c) => !c.ended);
    if (running.length < MAX_RUNNING) return;
    throw new ToolError(`${MAX_RUNNING} commands run in the background, and that is the most at once: ${running.map((c) => c.spec.id).join(", ")}.`);
  }

  /**
   * Let a command go on without the call that started it, for `limitMs` at most.
   * @internal
   */
  move(c: Command, by: MovedBy, limitMs = LIMIT_MS): void {
    if (c.ended || c.inBackground) return;
    let dir: string | undefined;
    try {
      dir = this.options.dir?.();
    } catch {
      // No place for a file: the command goes on without one.
    }
    c.toBackground(by, dir);
    if (!c.spec.service) c.limitTo(Math.min(limitMs, this.most));
    this.changed(c);
  }

  /**
   * Wait for the end of a command, for `ms` at most. Settles sooner when `signal` aborts or moveAll() is called.
   * @internal
   */
  async untilEnd(c: Command, ms: number, signal: AbortSignal): Promise<void> {
    if (c.ended || ms <= 0 || signal.aborted) return;
    let timer: NodeJS.Timeout | undefined;
    let leave = () => {};
    const left = new Promise<void>((resolve) => {
      leave = resolve;
      timer = setTimeout(resolve, this.hurry ? Math.min(ms, GRACE_MS) : ms);
      signal.addEventListener("abort", leave, { once: true });
      this.looking.add(leave);
    });
    await Promise.race([c.done, left]);
    clearTimeout(timer);
    signal.removeEventListener("abort", leave);
    this.looking.delete(leave);
  }

  /**
   * Wait until a service has printed its first words, or has ended: see BackgroundCommandsOptions.startMs.
   * @internal
   */
  async untilStarted(c: Command, signal: AbortSignal): Promise<void> {
    const quiet = new AbortController();
    let timer: NodeJS.Timeout | undefined;
    c.onPrint = () => {
      clearTimeout(timer);
      timer = setTimeout(() => quiet.abort(), QUIET_MS);
    };
    await this.untilEnd(c, this.options.startMs ?? START_MS, AbortSignal.any([signal, quiet.signal]));
    c.onPrint = undefined;
    clearTimeout(timer);
  }

  /** The commands that calls are waiting for, which moveAll() would move. */
  waited(): CommandInfo[] {
    return this.waitedFor().map((c) => c.info());
  }

  /**
   * The user's wish that the agent goes on now: the commands that calls are waiting for go on in the background, and a look
   * that waits is answered. Returns how many commands were moved.
   */
  moveAll(): number {
    for (const leave of [...this.looking]) leave();
    const waited = this.waitedFor();
    for (const c of waited) this.move(c, "user");
    return waited.length;
  }

  /**
   * From now on a command may run in the background for `ms` at most, one that is there already from now on: for an app whose
   * user may have gone, and that ends with the task. Services are not counted, as no task waits for them.
   */
  endWithin(ms: number): void {
    this.most = ms;
    for (const c of this.background()) if (!c.ended && !c.spec.service) c.limitTo(ms);
  }

  /**
   * A command of the background by its id, or a ToolError that names those there are.
   * @internal
   */
  find(id: string): Command {
    const c = this.commands.get(id);
    if (c?.inBackground) return c;
    const ids = this.background().map((b) => b.spec.id);
    throw new ToolError(`There is no background command "${id}". ${ids.length ? `There are: ${ids.join(", ")}.` : "There are none."}`);
  }

  /** Stop one that runs in the background, with everything it started. Resolves once it has ended; false when it was not running. */
  async stopCommand(id: string, by: StoppedBy = "user"): Promise<boolean> {
    const c = this.commands.get(id);
    if (!c?.inBackground || c.ended) return false;
    await c.stop(by);
    return true;
  }

  /**
   * For a conversation that goes on from a saved `log`: which of its commands ran when its process was killed, so that nobody
   * knows how they ended. Undefined when there are none, or the log says so already. Give it to the agent as a notice.
   */
  cutOff(log: readonly LogEvent[]): BackgroundReport | undefined {
    const content = cutOff(log, (id) => this.commands.has(id));
    return content === undefined ? undefined : { content, source: SOURCE };
  }

  /**
   * The conversation is over: stop everything, services too, and forget it. A run that still goes on gets no report, and can start
   * no command any more. Returns the ends that the model has not heard of, for the log: a conversation that is opened again
   * without them was cut off (see cutOff).
   */
  async close(): Promise<BackgroundReport[]> {
    this.over = true;
    const all = [...this.commands.values()];
    const untold = all.filter((c) => c.inBackground && !c.told);
    for (const c of all) c.told = true;
    const ended = new Set(all.filter((c) => c.ended));
    await Promise.all(all.map((c) => c.stop("task")));
    for (const c of all) this.commands.delete(c.spec.id);
    return untold.map((c) => ({ content: endNotice(c, !ended.has(c)), source: SOURCE }));
  }

  /** After close(), for an app that goes on with another conversation on the same object: commands can start again. */
  reopen(): void {
    this.over = false;
  }

  // --- Background ---

  /** Whether a run has nothing to do but wait for one of them. */
  get awaited(): boolean {
    return this.waiting.size > 0;
  }

  get active(): boolean {
    return this.background().some((c) => !c.ended && !c.spec.service);
  }

  /** One report for each command: what one printed can't pass for the end of another. */
  take(): BackgroundReport | undefined {
    this.hurry = false; // asked before each turn, which reads what the user wrote
    const c = this.background().find((b) => b.ended && !b.told);
    if (!c) return undefined;
    c.told = true;
    return { content: endNotice(c), source: SOURCE };
  }

  async wait(signal: AbortSignal): Promise<boolean> {
    while (!this.due && this.active && !signal.aborted) await this.nextEnd(signal);
    return this.due;
  }

  /** A look is answered now, and a call that waits for its command gets a few seconds more. */
  steered(now = false): void {
    this.hurry = true;
    for (const leave of [...this.looking]) leave();
    for (const c of this.waitedFor()) {
      if (now) this.move(c, "message");
      else this.moveSoon(c);
    }
  }

  remind(): BackgroundReport | undefined {
    const running = this.list().filter((c) => c.endedAt === undefined);
    return running.length ? { content: stillRunning(running), source: SOURCE } : undefined;
  }

  async stop({ interrupted = false, keep = false }: { interrupted?: boolean; keep?: boolean } = {}): Promise<void> {
    if (keep) return;
    const ending = this.background().filter((c) => !c.ended && (interrupted || !c.spec.service));
    await Promise.all(ending.map((c) => c.stop(interrupted ? "user" : "task")));
  }

  // ---

  /** The commands that calls are waiting for. */
  private waitedFor(): Command[] {
    return [...this.commands.values()].filter((c) => !c.inBackground && !c.ended);
  }

  private moveSoon(c: Command): void {
    const timer = setTimeout(() => this.move(c, "message"), GRACE_MS);
    void Promise.race([c.done, c.moved]).then(() => clearTimeout(timer));
  }

  /** An end that the model has not heard of. */
  private get due(): boolean {
    return this.background().some((c) => c.ended && !c.told);
  }

  private background(): Command[] {
    return [...this.commands.values()].filter((c) => c.inBackground);
  }

  private nextEnd(signal: AbortSignal): Promise<void> {
    return new Promise((resolve) => {
      const wake = () => {
        this.waiting.delete(wake);
        signal.removeEventListener("abort", wake);
        resolve();
      };
      this.waiting.add(wake);
      signal.addEventListener("abort", wake, { once: true });
    });
  }

  private ended(c: Command): void {
    if (this.commands.get(c.spec.id) !== c) return; // the conversation is over
    if (!c.inBackground) return void this.commands.delete(c.spec.id); // its call has the result
    this.changed(c);
    for (const wake of [...this.waiting]) wake();
  }

  private changed(c: Command): void {
    try {
      this.options.onChange?.(c.info());
    } catch {
      // Display only: a failing listener never fails a command.
    }
  }

  /** Short, and not a number that counts up: a conversation that goes on later must not give an id twice. */
  private newId(): string {
    for (;;) {
      const id = `sh-${randomInt(36 ** 4)
        .toString(36)
        .padStart(4, "0")}`;
      if (!this.commands.has(id)) return id;
    }
  }
}
