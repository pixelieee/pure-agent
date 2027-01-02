// What a swarm keeps on disk, in a folder beside the lead's log: for each worker its own conversation (`w-<name>.jsonl`)
// and what the swarm knows of it (`w-<name>.json`), so that a later session can show the workers and go on with them.
import fs from "node:fs";
import path from "node:path";
import { type LogEvent, ToolError, type Usage } from "@pure-agent/core";
import { replaceFile } from "../common/replace-file.js";
import { safe } from "../common/terminal-text.js";
import { readLog, savedEvents } from "./saved-log.js";
import { finished, type PastWorkers, taskCount } from "./swarm-earlier.js";
import type { Doing } from "./worker-activity.js";

/** What a worker may be called. */
export const WORKER_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;

/** Characters of a worker's title, and of its role as read. */
const MAX_LABEL = 80;
/** Names of those a worker builds on, as read. */
const MAX_AFTER = 16;

/** A few words on one line, with nothing in them that acts on a terminal or hides. */
export const label = (s: string): string => [...safe(s).replace(/\s+/g, " ").trim()].slice(0, MAX_LABEL).join("");

/** A worker as /swarm lists it. */
export interface WorkerInfo extends Partial<Doing> {
  name: string;
  role: string;
  /** A few words of the lead on what it does. */
  title?: string;
  /** "queued": its task has not begun. */
  state: "queued" | "working" | "done" | "stopped" | "failed";
  /** Those whose work it builds on. */
  after?: string[];
  /** Its own copy of the repository, when it does not work in the lead's directory. It may be gone: see swarm-worktree.ts. */
  worktree?: string;
  /** When its last task began, in ms since 1970. 0 for one that never began, or that an earlier version kept. */
  began: number;
  /** When that task ended; unset while it works. */
  ended?: number;

  tasks: number;
  turns: number;
  usage: Usage;
}

/** One that is kept beside its log: without what it does now, which only a worker at work has. */
export interface Saved extends Omit<WorkerInfo, keyof Doing> {
  /** The file of its role; undefined for a built-in one. Another agent can get the role's name. */
  roleFile?: string;
  /** The last of its tasks whose report is in the lead's saved log. */
  reported?: number;
  /** It came to a limit before its task was done, though it is "done", and the lead has not written to it since. */
  unfinished?: boolean;
  /** The commit that its worktree was made from. */
  base?: string;
}

/** For the user: the conversation of the worker `name` did not come along to the session's new folder. */
export const notCopied = (name: string, err: unknown): string =>
  `worker ${name}'s conversation could not be copied to the new session (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`;

/** The workers' files in `dir`, which is made when the first is written. */
export class WorkerFiles {
  constructor(private readonly dir: string) {}

  /** A file of the worker `name`. The prefix keeps names Windows reserves (con, nul) usable. */
  file(name: string, ext: "jsonl" | "json" | "prompt.md"): string {
    return path.join(this.dir, `w-${name}.${ext}`);
  }

  /** Whether the worker has a conversation. */
  has(name: string): boolean {
    return fs.existsSync(this.file(name, "jsonl"));
  }

  /** Its conversation; `cut` when the end is damaged. `working`: its last calls may still run. Throws when it can't be read. */
  log(name: string, working = false): { log: LogEvent[]; cut: boolean } {
    let cut = false;
    const log = (working ? savedEvents : readLog)(fs.readFileSync(this.file(name, "jsonl"), "utf8"), () => (cut = true));
    return { log, cut };
  }

  /** How many tasks its conversation has; undefined when it can't be read. */
  tasks(name: string): number | undefined {
    try {
      return this.has(name) ? taskCount(this.log(name).log) : 0;
    } catch {
      return undefined;
    }
  }

  /** What is added to the system prompt, for its process; returns the file. */
  writePrompt(name: string, prompt: string): string {
    const file = this.file(name, "prompt.md");
    this.write(file, prompt);
    return file;
  }

  hasPrompt(name: string): boolean {
    return fs.existsSync(this.file(name, "prompt.md"));
  }

  /** The same for a process that may be reading it: the file is moved into place as a whole, or stays as it is. */
  rewritePrompt(name: string, prompt: string): void {
    try {
      this.check(name);
      replaceFile(this.file(name, "prompt.md"), Buffer.from(prompt), { mode: 0o600 });
    } catch {
      // It knows fewer of the others then.
    }
  }

  /** Throws when the folder or one of the worker's files is a link: pure writes only to a folder and files of its own. */
  check(name: string): void {
    for (const at of [this.dir, ...(["jsonl", "json", "prompt.md"] as const).map((ext) => this.file(name, ext))])
      if (fs.lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink())
        throw new ToolError(
          `${at} is a link. A swarm's workers are kept in a folder and files of their own: remove the link, or use another session.`,
        );
  }

  make(): void {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
  }

  /** Copy the files of the worker `name` here from the folder `other`; what is not there is left out. Throws when it can't. */
  copy(other: WorkerFiles, name: string): void {
    other.check(name);
    this.check(name);
    this.make();
    for (const ext of ["jsonl", "json"] as const)
      if (fs.existsSync(other.file(name, ext))) this.write(this.file(name, ext), fs.readFileSync(other.file(name, ext)));
  }

  /** The file as a whole: one that is there is replaced, not written over. */
  private write(file: string, data: string | Buffer): void {
    replaceFile(file, Buffer.from(data), { mode: 0o600, orInPlace: true });
  }

  /** `earlier`: the state it had before the task that it waits with; a later session knows nothing of that one. */
  save({
    name,
    role,
    roleFile,
    title,
    after,
    state,
    began,
    ended,
    tasks,
    reported,
    unfinished,
    turns,
    usage,
    earlier,
    worktree,
    base,
  }: Saved & { earlier?: Saved["state"] }): void {
    try {
      this.check(name);
      const kept = state === "queued" ? (earlier ?? state) : state;
      const saved: Saved = {
        name,
        role,
        roleFile,
        title,
        after,
        state: kept,
        began,
        ended,
        tasks,
        reported,
        unfinished,
        turns,
        usage,
        worktree,
        base,
      };
      this.write(this.file(name, "json"), `${JSON.stringify(saved)}\n`);
    } catch {
      // Its log is what matters; without this file only a later session does not know the worker.
    }
  }

  /**
   * The workers of a conversation that are kept: those that its log has first, in that order, then the others by when they
   * last began. None is "working": they are of a swarm that is over.
   */
  load({ started, others }: PastWorkers): Saved[] {
    const known = new Set(started);
    const more = others ? this.names().filter((name) => !known.has(name)) : [];
    const read = (names: Iterable<string>) => [...names].flatMap((name) => this.read(name) ?? []);
    return [...read(known), ...read(more).sort((a, b) => a.began - b.began)];
  }

  /** The names that the files have. */
  private names(): string[] {
    try {
      return fs
        .readdirSync(this.dir)
        .flatMap((f) => /^w-(.+)\.json$/.exec(f)?.[1] ?? [])
        .sort();
    } catch {
      return []; // it is made with the first worker
    }
  }

  /** A damaged file hides that worker; its log stays on disk. */
  private read(name: string): Saved | undefined {
    try {
      if (!WORKER_NAME.test(name) || !this.has(name)) return undefined;
      const s = JSON.parse(fs.readFileSync(this.file(name, "json"), "utf8")) as Saved;
      if (s.name !== name) return undefined;
      const usage: Usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
      for (const k of Object.keys(usage) as (keyof Usage)[]) usage[k] = Number(s.usage?.[k]) || 0;
      const tasks = Number(s.tasks) || 0;
      const after = Array.isArray(s.after) ? s.after.filter((n) => typeof n === "string" && WORKER_NAME.test(n)).slice(0, MAX_AFTER) : [];
      const title = typeof s.title === "string" ? label(s.title) : "";
      return {
        name,
        role: label(String(s.role)),
        ...(typeof s.roleFile === "string" ? { roleFile: s.roleFile } : {}),
        ...(title ? { title } : {}),
        ...(after.length ? { after } : {}),
        state: s.state === "failed" || s.state === "done" ? s.state : s.state === "working" && this.finished(name, tasks) ? "done" : "stopped",
        began: Number(s.began) || 0,
        // One whose end nobody noted: when it last saved.
        ended: Number(s.ended) || Math.round(fs.statSync(this.file(name, "jsonl")).mtimeMs),
        tasks,
        ...(Number(s.reported) ? { reported: Number(s.reported) } : {}),
        ...(s.unfinished === true && s.state === "done" ? { unfinished: true } : {}),
        ...(typeof s.worktree === "string" && path.isAbsolute(s.worktree) ? { worktree: path.normalize(s.worktree) } : {}),
        ...(typeof s.base === "string" && /^[0-9a-f]{40,64}$/.test(s.base) ? { base: s.base } : {}),
        turns: Number(s.turns) || 0,
        usage,
      };
    } catch {
      return undefined;
    }
  }

  /** "working" on disk: pure itself ended without a word, and the worker with it, if it had not just finished. */
  private finished(name: string, tasks: number): boolean {
    try {
      return finished(this.log(name).log, tasks);
    } catch {
      return false;
    }
  }
}
