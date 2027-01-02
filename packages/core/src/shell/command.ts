// One shell command that may outlive the call that started it: its state, its output, and how it ends.
import { endOf } from "../cut.js";
import { OutputBuffer } from "../output-buffer.js";
import { truncate } from "../tools/util.js";
import type { ExecResult, Executor } from "../types.js";
import { OutputFile } from "./output-file.js";

/** Characters kept of what a command printed before it went to the background: its file begins with them. */
const EARLY_MAX = 1_000_000;
/** Characters kept of what the model has not seen. */
const UNSEEN_MAX = 20_000;
/** Characters kept of the end of the output, for the notice. */
const TAIL_MAX = 4_000;

/** Who stopped a command: the model, the user, the end of the task it belonged to, or its time limit. */
export type StoppedBy = "model" | "user" | "task" | "limit";

/** What an app shows of a background command. */
export interface CommandInfo {
  id: string;
  command: string;
  /** What it is for, in the model's words. */
  description?: string;
  /** It does not end by itself (a server), so a task does not wait for it. */
  service: boolean;
  /** Times in milliseconds since 1970. */
  startedAt: number;
  endedAt?: number;
  /** Once it has ended: null when it was killed or never started. */
  exitCode?: number | null;
  /** Set when it was stopped. */
  stoppedBy?: StoppedBy;
  /** The file with its output, if there is one. */
  file?: string;
}

/** Why a command goes on without the call that started it: the model asked for it, the call's time was up, the user moved it, or has written. */
export type MovedBy = "asked" | "time" | "user" | "message";

/** What to run, and what is known about it. */
export interface CommandSpec {
  id: string;
  command: string;
  description?: string;
  service: boolean;
}

/** A command from its start on. It begins in the foreground; toBackground() lets go of it. */
export class Command {
  readonly startedAt = Date.now();
  /** Resolves once it has ended and its file is written; never rejects. */
  readonly done: Promise<void>;
  /** Resolves when it goes to the background, with the reason. */
  readonly moved: Promise<MovedBy>;
  /** The model knows that it has ended. */
  told = false;
  inBackground = false;
  /** Called when it prints something, in the background too. */
  onPrint?: () => void;
  /** Once it has ended. Without the output when that was in the background: what is kept of it is in take() and last(). */
  result?: ExecResult;
  endedAt?: number;
  private stopping?: StoppedBy;
  private readonly killer = new AbortController();
  private letGo!: (by: MovedBy) => void;
  private early?: OutputBuffer = new OutputBuffer(EARLY_MAX);
  /** Twice what is shown of it, so that what is left out is cut once, in the middle of what is here. */
  private unseen = new OutputBuffer(2 * UNSEEN_MAX);
  private tail = "";
  private printed = 0;
  private file?: OutputFile;
  private limit?: NodeJS.Timeout;
  private limitAt = Infinity;

  /** `onOutput` gets what it prints for as long as it is in the foreground. */
  constructor(
    readonly spec: CommandSpec,
    exec: Executor,
    private onOutput?: (text: string) => void,
  ) {
    this.moved = new Promise((resolve) => (this.letGo = resolve));
    this.done = this.run(exec);
  }

  private async run(exec: Executor): Promise<void> {
    let r: ExecResult;
    try {
      r = await exec.exec(this.spec.command, { signal: this.killer.signal, onOutput: (text) => this.add(text) });
    } catch (err) {
      r = { stdout: "", stderr: err instanceof Error ? err.message : String(err), exitCode: null };
    }
    clearTimeout(this.limit);
    // A shell that did not start has printed nothing: the result says why.
    if (!this.printed) this.add(r.stdout + r.stderr);
    this.endedAt = Date.now();
    if (this.file) await this.file.close();
    this.result = this.inBackground ? { stdout: "", stderr: "", exitCode: r.exitCode, killed: r.killed } : r;
  }

  private add(text: string): void {
    if (!text) return;
    this.printed += text.length;
    this.early?.add(text);
    this.file?.add(text);
    this.unseen.add(text);
    this.tail = endOf(this.tail + text, TAIL_MAX);
    this.onOutput?.(text);
    this.onPrint?.();
  }

  get ended(): boolean {
    return this.result !== undefined;
  }

  /** Go on without the call that started it, with the output in a file in `dir`. */
  toBackground(by: MovedBy, dir?: string): void {
    if (this.inBackground || this.ended) return;
    this.inBackground = true;
    this.onOutput = undefined;
    if (dir !== undefined) this.file = OutputFile.create(dir, this.spec.id);
    this.file?.add(String(this.early));
    this.early = undefined;
    this.letGo(by);
  }

  /** Stop it when it still runs after `ms`. Of several limits the earliest counts. */
  limitTo(ms: number): void {
    const at = Date.now() + ms;
    if (this.ended || at >= this.limitAt) return;
    this.limitAt = at;
    clearTimeout(this.limit);
    this.limit = setTimeout(() => void this.stop("limit"), Math.max(0, ms));
  }

  /** Stop it with everything it started. Resolves once it has ended. */
  async stop(by: StoppedBy): Promise<void> {
    if (!this.ended) {
      this.stopping ??= by;
      this.killer.abort();
    }
    await this.done;
  }

  /** What it printed since the last call; a long output without its middle. */
  take(): string {
    const { unseen } = this;
    this.unseen = new OutputBuffer(2 * UNSEEN_MAX);
    return truncate(String(unseen), UNSEEN_MAX, unseen.length);
  }

  /** The last `lines` lines it printed, and whether that is all of them. */
  last(lines: number): { text: string; all: boolean } {
    const all = this.tail.trimEnd().split("\n");
    return { text: all.slice(-lines).join("\n"), all: all.length <= lines && this.printed <= TAIL_MAX };
  }

  info(): CommandInfo {
    const { id, command, description, service } = this.spec;
    // Windows gives a killed process an exit code too, which says nothing of the command.
    const stoppedBy = this.result?.killed ? this.stopping : undefined;
    return {
      id,
      command,
      ...(description ? { description } : {}),
      service,
      startedAt: this.startedAt,
      ...(this.result ? { endedAt: this.endedAt, exitCode: stoppedBy ? null : this.result.exitCode } : {}),
      // It may have ended by itself just before it would have been killed.
      ...(stoppedBy ? { stoppedBy } : {}),
      ...(this.file ? { file: this.file.path } : {}),
    };
  }
}
