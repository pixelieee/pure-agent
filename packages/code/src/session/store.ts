// Saved conversations. Each interactive session is a JSON Lines log (the agent's own format) under the
// user's pure directory, one folder per project, with a small sidecar that the resume list reads:
//   ~/.pure/sessions/<project>/<id>.jsonl        the log, rewritten at each step of a task
//   ~/.pure/sessions/<project>/<id>.meta.json    { id, cwd, title, model, created, updated, turns }
// A store never overwrites a log that changed on disk since it last read or wrote it: another pure has
// continued that conversation, and rewriting the file would drop its turns (#113).
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { toJSONL, type LogEvent } from "@pure-agent/core";
import { ownText } from "../common/blocks.js";
import { replaceFile, sweepTemporary } from "../common/replace-file.js";
import { readLog } from "./saved-log.js";

export interface SessionMeta {
  id: string;
  cwd: string;
  /** The first prompt with text, on one line; or the name it was given. */
  title: string;
  /** The title was set by /rename, or by `name` of --rpc: saving keeps it instead of the first prompt. */
  named?: boolean;
  model: string;
  created: number;
  updated: number;
  /** Tasks started. */
  turns: number;
}

/** The folder for one project: its base name plus a short hash of the full path, so it is readable and unique. */
export function projectDir(home: string, cwd: string): string {
  const abs = path.resolve(cwd);
  const key = process.platform === "win32" ? abs.toLowerCase() : abs;
  const name =
    path
      .basename(abs)
      .replace(/[^\w.-]+/g, "-")
      .slice(0, 40) || "root";
  return path.join(home, "sessions", `${name}-${createHash("sha256").update(key).digest("hex").slice(0, 8)}`);
}

/** A new session id: 8 random hex digits (`3fa91c07`); the sidecar keeps the times. */
export const newId = (): string => randomBytes(4).toString("hex");

/** A text as a session's title: on one line, at most 200 characters. */
export const sessionTitle = (text: string): string => text.replace(/\s+/g, " ").trim().slice(0, 200);

/** The first words of the user in a log. Before there are any, a conversation that starts with a picture is an "[image]". */
const firstPrompt = (log: readonly LogEvent[]): string => {
  let picture = false;
  for (const e of log) {
    if (e.type !== "user") continue;
    const title = sessionTitle(ownText(e.content));
    if (title) return title;
    picture ||= typeof e.content !== "string" && e.content.some((b) => b.type === "image");
  }
  return picture ? "[image]" : "";
};

/** A log's bytes, as far as telling a change apart goes: their length and a SHA-256 of them. */
interface Fingerprint {
  size: number;
  hash: string;
}

const fingerprint = (bytes: Buffer): Fingerprint => ({ size: bytes.length, hash: createHash("sha256").update(bytes).digest("hex") });

export class SessionStore {
  readonly dir: string;
  /** Each log as this store last read or wrote it. */
  private readonly seen = new Map<string, Fingerprint>();
  private swept = false;
  constructor(
    readonly home: string,
    readonly cwd: string,
  ) {
    this.dir = projectDir(home, cwd);
  }

  file(id: string): string {
    return path.join(this.dir, `${id}.jsonl`);
  }

  /**
   * Write the log and its sidecar. Files are private to the user (0600 on POSIX). Returns false, and writes
   * nothing, when the log on disk is not the one this store last read or wrote: someone else saved it since. True, and
   * nothing written, when `log` has nothing new since then and that log goes on from it: there is nothing to lose.
   * `midTask`: another save follows, so throw rather than write over a file that can't be replaced now, and leave the
   * sidecar as it is once it has this task.
   */
  save(id: string, log: readonly LogEvent[], model: string, created: number, midTask = false): boolean {
    if (!log.length) return true;
    const bytes = Buffer.from(toJSONL(log), "utf8");
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const token = this.acquireLock(id);
    if (!token) return false;
    try {
      if (this.changed(id)) return this.seen.get(id)?.hash === fingerprint(bytes).hash && this.holds(id, bytes);
      replaceFile(this.file(id), bytes, { mode: 0o600, orInPlace: !midTask });
      this.seen.set(id, fingerprint(bytes));
      if (!this.swept) sweepTemporary(this.dir);
      this.swept = true;
      const prev = this.meta(id);
      const turns = log.filter((e) => e.type === "user" && !e.steer).length;
      if (midTask && prev?.turns === turns && prev.model === model) return true;
      const meta: SessionMeta = {
        id,
        cwd: path.resolve(this.cwd),
        title: prev?.named ? prev.title : firstPrompt(log),
        ...(prev?.named ? { named: true } : {}),
        model,
        created,
        updated: Date.now(),
        turns,
      };
      this.writeMeta(meta, !midTask);
      return true;
    } finally {
      this.releaseLock(id, token);
    }
  }

  private lockPath(id: string): string {
    return path.join(this.dir, `${id}.lock`);
  }

  /**
   * Acquire an exclusive per-session lock so fingerprint verification and replacement are serialized.
   * Never steals or removes an existing lock: a held or abandoned lock returns undefined so the caller forks cleanly
   * to a new session id rather than risking concurrent overwrites.
   */
  private acquireLock(id: string): string | undefined {
    const lock = this.lockPath(id);
    const token = `${process.pid}:${randomBytes(8).toString("hex")}\n`;
    let fd: number;
    try {
      fd = fs.openSync(lock, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return undefined;
      throw err;
    }
    let closed = false;
    try {
      fs.writeFileSync(fd, token, "utf8");
      closed = true;
      fs.closeSync(fd);
    } catch (writeErr) {
      if (!closed) {
        try {
          fs.closeSync(fd);
        } catch {
          // Best-effort cleanup after write failure.
        }
      }
      try {
        fs.unlinkSync(lock);
      } catch {
        // Already gone.
      }
      throw writeErr;
    }
    return token;
  }

  private releaseLock(id: string, token: string): void {
    const lock = this.lockPath(id);
    try {
      if (fs.readFileSync(lock, "utf8") === token) fs.unlinkSync(lock);
    } catch {
      // Already gone or replaced.
    }
  }

  private writeMeta(meta: SessionMeta, orInPlace: boolean): void {
    replaceFile(path.join(this.dir, `${meta.id}.meta.json`), Buffer.from(JSON.stringify(meta) + "\n", "utf8"), { mode: 0o600, orInPlace });
  }

  /** True when the log on disk differs from what this store last read or wrote. A log not on disk has not changed. */
  private changed(id: string): boolean {
    let size: number;
    try {
      size = fs.statSync(this.file(id)).size;
    } catch {
      return false;
    }
    const seen = this.seen.get(id);
    if (seen?.size !== size) return true;
    return fingerprint(fs.readFileSync(this.file(id))).hash !== seen.hash;
  }

  /** Whether the log on disk starts with `bytes`. */
  private holds(id: string, bytes: Buffer): boolean {
    return fs.readFileSync(this.file(id)).subarray(0, bytes.length).equals(bytes);
  }

  /** Whether the log on disk goes on from the whole of `log`: another pure added to it. */
  wentOn(id: string, log: readonly LogEvent[]): boolean {
    const bytes = Buffer.from(toJSONL(log), "utf8");
    try {
      return fs.statSync(this.file(id)).size > bytes.length && this.holds(id, bytes);
    } catch {
      return false;
    }
  }

  /** A session's sidecar, if it has been saved. */
  meta(id: string): SessionMeta | undefined {
    try {
      return JSON.parse(fs.readFileSync(path.join(this.dir, `${id}.meta.json`), "utf8")) as SessionMeta;
    } catch {
      return undefined;
    }
  }

  /** Give a saved session a name, shown in place of its first prompt. False when it has not been saved yet. */
  rename(id: string, title: string): boolean {
    const meta = this.meta(id);
    if (!meta) return false;
    this.writeMeta({ ...meta, title, named: true }, true);
    return true;
  }

  /** This project's sessions, newest first. */
  list(): SessionMeta[] {
    let names: string[];
    try {
      names = fs.readdirSync(this.dir).filter((n) => n.endsWith(".meta.json"));
    } catch {
      return [];
    }
    const out: SessionMeta[] = [];
    for (const n of names) {
      try {
        const m = JSON.parse(fs.readFileSync(path.join(this.dir, n), "utf8")) as SessionMeta;
        // During a task only the log is written: its time says when the session was last saved.
        if (typeof m.id === "string") out.push({ ...m, updated: Math.max(m.updated, Math.round(fs.statSync(this.file(m.id)).mtimeMs)) });
      } catch {
        // No log, or a damaged sidecar, which hides that session from the list; its log stays on disk.
      }
    }
    return out.sort((a, b) => b.updated - a.updated);
  }

  /** A session by id, unique id prefix, or 1-based place in `list()`. */
  find(ref: string): SessionMeta | undefined {
    const all = this.list();
    if (/^\d{1,3}$/.test(ref)) return all[Number(ref) - 1];
    const hits = all.filter((m) => m.id.startsWith(ref));
    return hits.length === 1 ? hits[0] : all.find((m) => m.id === ref);
  }

  /** Throws when a session's log cannot be read. Unlike load(), it does not count as reading it. */
  check(id: string): void {
    readLog(fs.readFileSync(this.file(id), "utf8"));
  }

  /**
   * A saved session's log; later saves of it check against what was read here. `onCut` is called when its end was
   * damaged and is left out (see readLog). Throws when it cannot be read.
   */
  load(id: string, onCut?: () => void): LogEvent[] {
    const bytes = fs.readFileSync(this.file(id));
    const log = readLog(bytes.toString("utf8"), onCut);
    this.seen.set(id, fingerprint(bytes));
    return log;
  }
}

/**
 * The log as events the transcript draws, for showing a resumed conversation: the last `turns` tasks,
 * with each model turn split back into its text and tool calls. `ends`: also how each task ended (done, failure).
 */
export function replay(log: readonly LogEvent[], turns = 10, ends = false): { type: string; [k: string]: unknown }[] {
  const starts = log.flatMap((e, i) => (e.type === "user" && !e.steer ? [i] : []));
  const from = starts.length > turns ? starts[starts.length - turns] : 0;
  const out: { type: string; [k: string]: unknown }[] = [];
  for (const e of log.slice(from)) {
    if (e.type === "model_response") {
      for (const b of e.message.content) {
        if (b.type === "text") out.push({ type: "text", delta: b.text });
        else if (b.type === "tool_use") out.push({ type: "tool_call", id: b.id, name: b.name, input: b.input });
      }
      out.push(e);
    } else if (e.type === "done" || e.type === "failure" ? ends : e.type !== "retry") out.push({ ...e });
  }
  return out;
}
