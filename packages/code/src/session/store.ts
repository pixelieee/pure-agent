// Saved conversations. Each interactive session is a JSON Lines log (the agent's own format) under the
// user's pure directory, one folder per project, with a small sidecar that the resume list reads:
//   ~/.pure/sessions/<project>/<id>.jsonl        the log, appended when unchanged or rewritten atomically
//   ~/.pure/sessions/<project>/<id>.meta.json    { id, cwd, title, model, created, updated, turns }
// A store never overwrites a log that changed on disk since it last read or wrote it: another pure has
// continued that conversation, and rewriting the file would drop its turns (#113).
import { createHash, type Hash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { toJSONL, type LogEvent } from "@pure-agent/core";
import { ownText } from "../common/blocks.js";
import { projectName } from "../common/project-name.js";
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

/** The folder with the conversations of one directory. */
export const projectDir = (home: string, cwd: string): string => path.join(home, "sessions", projectName(cwd));

/** A new session id: 8 random hex digits (`3fa91c07`); the sidecar keeps the times. */
export const newId = (): string => randomBytes(4).toString("hex");

/** What a sidecar's name ends with, after the session's id. */
export const META = ".meta.json";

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

/** File metadata stamp used to skip re-reading and re-hashing an unchanged log on append. */
interface Stamp {
  dev: bigint;
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
  nlink: bigint;
}

/** A log as this store last read or wrote it: length, incremental SHA-256, stat stamp, and saved event objects. */
interface Seen {
  size: number;
  hash: string;
  hasher: Hash;
  stamp?: Stamp;
  /** Cloned event prefix on disk when the log ends cleanly with `\n` and has no synthetic recovery events. */
  events?: LogEvent[];
}

const toStamp = (st: fs.BigIntStats): Stamp => ({
  dev: st.dev,
  ino: st.ino,
  size: st.size,
  mtimeNs: st.mtimeNs,
  ctimeNs: st.ctimeNs,
  nlink: st.nlink,
});

const sameHandle = (a: Stamp, b: Stamp): boolean =>
  a.dev === b.dev &&
  a.ino === b.ino &&
  a.size === b.size &&
  a.mtimeNs === b.mtimeNs &&
  a.nlink === b.nlink &&
  (process.platform === "win32" || a.ctimeNs === b.ctimeNs);

const sameStamp = (a?: Stamp, b?: Stamp): boolean => !!a && !!b && sameHandle(a, b) && a.ctimeNs === b.ctimeNs;

function statStamp(file: string): Stamp | undefined {
  try {
    return toStamp(fs.statSync(file, { bigint: true }));
  } catch {
    return undefined;
  }
}

const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

function makeSeen(bytes: Buffer, stamp?: Stamp, events?: LogEvent[]): Seen {
  const hasher = createHash("sha256").update(bytes);
  return { size: bytes.length, hash: hasher.copy().digest("hex"), hasher, stamp, events };
}

/**
 * Undo a partial or concurrent tail append of `delta` to `file`, only if the inode and size match and the file's
 * trailing bytes belong to `delta`. When `exactLen` is omitted (a failed writeSync that threw before returning),
 * only a strict partial non-newline-terminated prefix is trimmed so a concurrent writer's complete event is never removed.
 */
function rollbackTail(file: string, ino: bigint, expectedSize: bigint, delta: Buffer, exactLen?: number): boolean {
  if (!delta.length) return true;
  let rfd: number | undefined;
  try {
    rfd = fs.openSync(file, "r+");
    const st = fs.fstatSync(rfd, { bigint: true });
    if (st.ino !== ino || st.size !== expectedSize) return false;
    const size = Number(st.size);
    const probeLen = exactLen ?? Math.min(delta.length - 1, size);
    if (probeLen <= 0 || size < probeLen) return false;
    const actual = Buffer.allocUnsafe(probeLen);
    if (fs.readSync(rfd, actual, 0, probeLen, size - probeLen) !== probeLen) return false;
    let trim = 0;
    if (exactLen !== undefined) {
      if (!actual.equals(delta.subarray(0, exactLen))) return false;
      trim = exactLen;
    } else {
      // Never cross a completed '\n' record boundary when written === 0; trim only an incomplete trailing fragment of delta.
      const nl = actual.lastIndexOf(0x0a);
      const incomplete = actual.subarray(nl + 1);
      if (!incomplete.length) return false;
      const matchesLineStart =
        delta.subarray(0, incomplete.length).equals(incomplete) || delta.indexOf(Buffer.concat([Buffer.from([0x0a]), incomplete])) !== -1;
      if (!matchesLineStart) return false;
      trim = incomplete.length;
    }
    fs.ftruncateSync(rfd, size - trim);
    fs.fsyncSync(rfd);
    return true;
  } catch {
    return false;
  } finally {
    if (rfd !== undefined) fs.closeSync(rfd);
  }
}

/** Maximum number of sessions whose cloned event arrays are kept for incremental append (covers active + resuming). */
const MAX_CACHED_EVENTS = 2;

export class SessionStore {
  readonly dir: string;
  /** Each log as this store last read or wrote it. */
  private readonly seen = new Map<string, Seen>();
  /** Most-recently-used order of session ids currently retaining cloned `events`. */
  private readonly cachedEvents: string[] = [];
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

  /** Keep cloned event history only for the most recent sessions (bounded) so memory stays O(1) across switches. */
  private cacheSeen(id: string, entry: Seen): void {
    const idx = this.cachedEvents.indexOf(id);
    if (idx !== -1) this.cachedEvents.splice(idx, 1);
    if (entry.events) {
      this.cachedEvents.push(id);
      while (this.cachedEvents.length > MAX_CACHED_EVENTS) {
        const oldest = this.cachedEvents.shift()!;
        const old = this.seen.get(oldest);
        if (old) old.events = undefined;
      }
    }
    this.seen.set(id, entry);
  }

  /** True only when `file` is positively known to be absent (ENOENT) or unlinked-safe (nlink === 1). */
  private canWriteInPlace(file: string): boolean {
    try {
      return fs.statSync(file, { bigint: true }).nlink === 1n;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  /** Capture a stat stamp only when the file on disk still holds `bytes`, avoiding equal-size concurrent contamination. */
  private verifiedStamp(file: string, bytes: Buffer): Stamp | undefined {
    try {
      const before = statStamp(file);
      if (!before || before.size !== BigInt(bytes.length)) return undefined;
      const disk = fs.readFileSync(file);
      const after = statStamp(file);
      return after && sameStamp(before, after) && disk.equals(bytes) ? after : undefined;
    } catch {
      return undefined;
    }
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
    const seen = this.seen.get(id);
    const file = this.file(id);
    const appended = seen ? this.tryAppend(id, seen, log, midTask) : "fallback";
    if (appended === "fallback") {
      const bytes = Buffer.from(toJSONL(log), "utf8");
      const nothingNew = () => this.seen.get(id)?.hash === sha256(bytes) && this.holds(id, bytes);
      if (this.changed(id)) return nothingNew();
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      // Asked again right before the file takes its place: another pure may have saved while this one wrote.
      const still = () => !this.changed(id);
      const orInPlace = !midTask && this.canWriteInPlace(file);
      if (!replaceFile(file, bytes, { mode: 0o600, orInPlace, still })) return nothingNew();
      this.cacheSeen(id, makeSeen(bytes, this.verifiedStamp(file, bytes), structuredClone([...log])));
    }
    if (!this.swept) sweepTemporary(this.dir);
    this.swept = true;
    const prev = this.meta(id);
    const turns = log.filter((e) => e.type === "user" && !e.steer).length;
    if ((midTask || appended === "noop") && prev?.turns === turns && prev.model === model) return true;
    const curSeen = this.seen.get(id);
    // A log that another pure has changed by now has that one's sidecar. Without a stamp to go by, its content says so.
    if (!sameStamp(curSeen?.stamp, statStamp(file)) && this.maybeChanged(id)) return true;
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
  }

  /**
   * Fast path when the file's stat stamp is unchanged, it is not hard-linked, and `log` extends the exact
   * saved events: append only the new lines with `O_APPEND` and flush, rolling back only our own tail on
   * a partial write or concurrent append. Returns "fallback" to use the full check and atomic replacement path.
   */
  private tryAppend(id: string, seen: Seen, log: readonly LogEvent[], midTask: boolean): "appended" | "noop" | "fallback" {
    if (!seen.events || !seen.stamp || log.length < seen.events.length) return "fallback";
    for (let i = 0; i < seen.events.length; i++) if (!isDeepStrictEqual(log[i], seen.events[i])) return "fallback";
    const file = this.file(id);
    const cur = statStamp(file);
    if (cur?.nlink !== 1n || !sameStamp(seen.stamp, cur)) return "fallback";
    if (log.length === seen.events.length) return "noop";
    const added = log.slice(seen.events.length);
    const delta = Buffer.from(toJSONL(added), "utf8");
    let fd: number;
    try {
      fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_APPEND);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? "";
      if (code === "ENOENT" || code === "EACCES" || code === "EROFS" || (!midTask && (code === "EBUSY" || code === "EPERM"))) return "fallback";
      throw err;
    }
    let st: Stamp;
    let written = 0;
    let afterStamp: Stamp | undefined;
    let rollbackConcurrent = false;
    let writeErr: unknown;
    let proceeded = false;
    try {
      st = toStamp(fs.fstatSync(fd, { bigint: true }));
      if (st.nlink === 1n && sameHandle(seen.stamp, st)) {
        proceeded = true;
        try {
          while (written < delta.length) written += fs.writeSync(fd, delta, written, delta.length - written);
          fs.fsyncSync(fd);
          afterStamp = toStamp(fs.fstatSync(fd, { bigint: true }));
        } catch (err) {
          writeErr = err;
          try {
            afterStamp = toStamp(fs.fstatSync(fd, { bigint: true }));
          } catch {
            afterStamp = undefined;
          }
        }
        if (writeErr === undefined && afterStamp && afterStamp.size !== BigInt(seen.size + delta.length)) {
          try {
            const atOffset = Buffer.allocUnsafe(delta.length);
            if (fs.readSync(fd, atOffset, 0, delta.length, seen.size) === delta.length && !atOffset.equals(delta)) {
              rollbackConcurrent = true;
            }
          } catch {
            // Inconclusive read: never authorize destructive rollback.
          }
        }
      }
    } finally {
      fs.closeSync(fd);
    }
    if (!proceeded) return "fallback";
    const afterSize = afterStamp?.size ?? 0n;
    if (writeErr !== undefined) {
      seen.stamp = undefined;
      const grew = afterSize > BigInt(seen.size);
      const rolled = !grew || rollbackTail(file, st!.ino, afterSize, delta, written > 0 ? written : undefined);
      if (!rolled) seen.events = undefined;
      throw writeErr;
    }
    /** Remember the log with `delta` at its end. Without a stamp the next save checks the content. */
    const remember = (stamp?: Stamp): "appended" => {
      seen.hasher.update(delta);
      const hash = seen.hasher.copy().digest("hex");
      const events = [...seen.events!, ...structuredClone(added)];
      this.cacheSeen(id, { size: seen.size + delta.length, hash, hasher: seen.hasher, stamp, events });
      return "appended";
    };
    const expectedSize = BigInt(seen.size + delta.length);
    if (afterSize !== expectedSize) {
      if (!rollbackConcurrent) {
        // Our append landed first (or offset verification was inconclusive); never truncate, skip stale meta, and let the next save detect divergence.
        return remember();
      }
      // Verified another writer appended a different event at seen.size before our write; undo only our tail and fall back to changed().
      seen.stamp = undefined;
      if (!rollbackTail(file, st!.ino, afterSize, delta, delta.length)) seen.events = undefined;
      return "fallback";
    }
    const nextStamp = statStamp(file);
    if (nextStamp && afterStamp && sameHandle(afterStamp, nextStamp)) return remember(nextStamp);
    // Something touched the file since: another writer, or a file server, a sync program or a scanner that only set its time.
    if (nextStamp?.ino === st!.ino) return remember();
    seen.stamp = undefined; // another file is in its place
    return "fallback";
  }

  private writeMeta(meta: SessionMeta, orInPlace: boolean): void {
    replaceFile(path.join(this.dir, `${meta.id}${META}`), Buffer.from(JSON.stringify(meta) + "\n", "utf8"), { mode: 0o600, orInPlace });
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
    return sha256(fs.readFileSync(this.file(id))) !== seen.hash;
  }

  /** As changed(), and true when the log can't be read now: for what can wait for the next save. */
  private maybeChanged(id: string): boolean {
    try {
      return this.changed(id);
    } catch {
      return true;
    }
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
      const meta = JSON.parse(fs.readFileSync(path.join(this.dir, `${id}${META}`), "utf8")) as SessionMeta;
      return meta.id === id ? meta : undefined; // the file's name says whose it is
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
      names = fs.readdirSync(this.dir).filter((n) => n.endsWith(META));
    } catch {
      return [];
    }
    const out: SessionMeta[] = [];
    for (const n of names) {
      const m = this.meta(n.slice(0, -META.length));
      try {
        // During a task only the log is written: its time says when the session was last saved.
        if (m) out.push({ ...m, updated: Math.max(m.updated, Math.round(fs.statSync(this.file(m.id)).mtimeMs)) });
      } catch {
        // No log. A damaged sidecar hides the session from the list as well; its log stays on disk.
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
    const file = this.file(id);
    const before = statStamp(file);
    const bytes = fs.readFileSync(file);
    const after = statStamp(file);
    const text = bytes.toString("utf8");
    let cut = false;
    const log = readLog(text, () => {
      cut = true;
      onCut?.();
    });
    let nonEmpty = 0;
    for (const line of text.split("\n")) if (line.trim()) nonEmpty++;
    const stamp = before && after && sameStamp(before, after) && after.size === BigInt(bytes.length) ? after : undefined;
    // Only cache events when the file ended cleanly with `\n` and readLog() synthesized no LOST_RESULT entries.
    const clean = !cut && log.length === nonEmpty && (bytes.length === 0 || bytes[bytes.length - 1] === 0x0a);
    this.cacheSeen(id, makeSeen(bytes, stamp, clean ? structuredClone(log) : undefined));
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
    } else if (e.type === "partial_response") out.push({ type: "text", delta: e.text }, { ...e });
    else if (e.type === "done" || e.type === "failure" ? ends : e.type !== "retry") out.push({ ...e });
  }
  return out;
}
