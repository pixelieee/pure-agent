// Saved conversations. Each interactive session is a JSON Lines log (the agent's own format) under the
// user's pure directory, one folder per project, with a small sidecar that the resume list reads:
//   ~/.pure/sessions/<project>/<id>.jsonl        the log, extended at each step of a task
//   ~/.pure/sessions/<project>/<id>.meta.json    { id, cwd, title, model, created, updated, turns }
// A store never overwrites a log that changed on disk since it last read or wrote it: another pure has
// continued that conversation, and rewriting the file would drop its turns (#113).
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { types } from "node:util";
import { fromJSONL, toJSONL, type LogEvent } from "@pure-agent/core";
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

// A writer claims the generation above a dead owner before removing any older locks.
function lockGens(dir: string, id: string) {
  const prefix = id + ".lock.";
  const names = fs.readdirSync(dir).filter((name) => name.startsWith(prefix) && /^[1-9]\d*$/.test(name.slice(prefix.length)));
  return names.map((name) => ({ gen: Number(name.slice(prefix.length)), file: path.join(dir, name) })).sort((a, b) => a.gen - b.gen);
}
const [host, start] = [os.hostname().replace(/\s/g, "_"), String(Math.floor(performance.timeOrigin))];
// Linux exposes the process start tick in field 22, after a name that may contain spaces or parentheses.
const startTick = (pid: number) => fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ")[19];
const [HOST_NS, born] = (() => {
  if (process.platform !== "linux") return [host, start];
  try {
    return [host + ":" + fs.readlinkSync("/proc/self/ns/pid"), startTick(process.pid)];
  } catch {
    return [`${host}:unknown-${randomBytes(8).toString("hex")}`, start];
  }
})();
type FileStamp = fs.BigIntStats;
const [active, pendingRelease] = [new Set<string>(), new Map<string, [lock: string, created?: FileStamp, mine?: string]>()];
const busy = (id: string) => Object.assign(new Error(`session ${id} is busy`), { code: "EBUSY" });
type Locked = (ownsLock: () => boolean) => boolean;
const pause = new Int32Array(new SharedArrayBuffer(4));
const wait = (ms = 5) => Atomics.wait(pause, 0, 0, ms);
const code = (err: unknown) => (err as NodeJS.ErrnoException)?.code;
const remove = (file: string) => fs.rmSync(file, { force: true });
function withCleanup<T>(run: () => T, cleanup: () => void, key: string, always = true): T {
  let result: T;
  try {
    result = run();
  } catch (err) {
    try {
      cleanup();
    } catch (secondary) {
      if (err && typeof err === "object" && Object.isExtensible(err)) Reflect.defineProperty(err, key, { value: secondary });
    }
    throw err;
  }
  if (always) cleanup();
  return result;
}
const withFd = <T>(fd: number, run: (fd: number) => T) => withCleanup(run.bind(null, fd), () => fs.closeSync(fd), "closeError");
const transient = (err: unknown) => code(err) === "EPERM" || code(err) === "EBUSY";
const regular = (file: string) => fs.lstatSync(file, { throwIfNoEntry: false })?.isFile();
const owner = (f: string) => (regular(f) ? inspect(f, (fd, s) => (s.size <= 1024n ? readAt(fd, Number(s.size))?.toString() : null), null) : null);
function release(prefix: string, lock: string, created?: FileStamp, mine?: string) {
  for (let attempt = 1; ; attempt++, wait()) {
    try {
      const cur = fs.lstatSync(lock, { bigint: true, throwIfNoEntry: false });
      if (!cur?.isFile() || (created ? !sameFile(cur, created) : cur.size !== 0n)) return; // Before fstat, only an empty claim is ours.
      if (!created) [created, mine] = [cur, ""];
      const token = owner(lock);
      if (mine !== undefined ? token !== mine : token == null || token.includes("\n")) return;
      return remove(lock);
    } catch (err) {
      if (code(err) === "ENOENT") return;
      if (transient(err) && attempt < 6) continue;
      pendingRelease.set(prefix, [lock, created, mine]);
      throw err;
    }
  }
}
function flushPending(prefix: string) {
  const pending = pendingRelease.get(prefix);
  if (!pending || active.has(prefix)) return;
  release(prefix, ...pending);
  pendingRelease.delete(prefix);
}
function take(dir: string, id: string, prefix: string, nextGen: number, run: Locked): boolean | undefined {
  const [lock, mine] = [`${prefix}.${nextGen}`, `${HOST_NS} ${process.pid} ${born} ${randomBytes(8).toString("hex")}\n`];
  const tmp = `${lock}.${process.pid}-${newId()}.tmp`;
  const staged = fs.openSync(tmp, "wx", 0o600);
  const acquire = () => {
    let direct: number | undefined;
    let claim: [created?: FileStamp, token?: string] = [];
    const init = (fd: number) => {
      claim[0] = fs.fstatSync(fd, { bigint: true });
      fs.writeFileSync(fd, mine);
      claim[1] = mine;
    };
    withFd(staged, init);
    try {
      try {
        fs.linkSync(tmp, lock);
      } catch (err) {
        if (!["EXDEV", "ENOTSUP", "ENOSYS"].includes(code(err) ?? "") && !(code(err) === "EPERM" && !statFile(lock))) throw err;
        direct = fs.openSync(lock, "wx", 0o600);
        claim = [];
      }
    } catch (err) {
      if (code(err) === "EEXIST" || transient(err)) return;
      throw err;
    }
    const enter = () => {
      if (direct !== undefined) withFd(direct, init);
      let failure: unknown; // replaceFile may call still() again. A failed ownership read must stay fatal.
      const owns = () => {
        if (failure) throw failure;
        try {
          return sameFile(statFile(lock), claim[0]!) && owner(lock) === mine;
        } catch (err) {
          throw (failure = err);
        }
      };
      const after = lockGens(dir, id);
      if (after.some(({ gen, file }) => gen > nextGen || (gen < nextGen && !abandoned(file) && statFile(file))) || !owns()) return;
      for (const { gen, file } of after) if (gen < nextGen && abandoned(file)) remove(file);
      return run(owns);
    };
    return withCleanup(enter, () => release(prefix, lock, ...claim), "unlockError");
  };
  return withCleanup(acquire, () => remove(tmp), "cleanupError");
}
function abandoned(lock: string): boolean {
  let pid: number | undefined;
  try {
    const match = /^(\S+) (\d+) (\d+) [0-9a-f]+\n$/.exec(owner(lock) ?? "");
    pid = Number(match?.[2]);
    if (!match || match[1] !== HOST_NS || !Number.isSafeInteger(pid) || pid <= 0) return false;
    if (pid === process.pid) return match[3] !== born;
    process.kill(pid, 0);
    const tick = HOST_NS !== host && startTick(pid);
    return !!tick && tick !== match[3];
  } catch (err) {
    if (pid === undefined && !transient(err) && code(err) !== "ENOENT") throw err;
    return pid !== undefined && code(err) === "ESRCH";
  }
}
const SAMPLE_BYTES = 4096;
const { O_RDONLY, O_RDWR, O_APPEND, O_NONBLOCK: NO_WAIT = 0 } = fs.constants;
const statFile = (file: string) => fs.statSync(file, { bigint: true, throwIfNoEntry: false });
// Check before open and again on the nonblocking descriptor, in case a pipe took the file's place.
class NotRegular extends Error {}
function inspect<T>(file: string, read: (fd: number, pre: FileStamp, before?: FileStamp) => T, missing?: T, flags = O_RDONLY, allowBusy = false): T {
  const before = statFile(file);
  if (before && !before.isFile()) throw new NotRegular("not a regular file");
  let fd: number;
  try {
    fd = fs.openSync(file, flags | NO_WAIT);
  } catch (err) {
    if ((missing !== undefined && code(err) === "ENOENT") || (allowBusy && (transient(err) || code(err) === "EACCES"))) return missing!;
    throw err;
  }
  return withFd(fd, () => {
    const pre = fs.fstatSync(fd, { bigint: true });
    if (!pre.isFile()) throw new NotRegular("not a regular file");
    return read(fd, pre, before);
  });
}
const sameFile = (a: FileStamp | undefined, b: FileStamp) => a?.dev === b.dev && a.ino === b.ino;
const sameStamp = (a: FileStamp, b: FileStamp | undefined, ctime = a.ctimeNs) =>
  !!b && sameFile(a, b) && a.size === b.size && a.mtimeNs === b.mtimeNs && ctime === b.ctimeNs;
const unchanged = (file: string, fd: number, pre: FileStamp) => sameStamp(fs.fstatSync(fd, { bigint: true }), pre) && sameStamp(pre, statFile(file));
/** A log's bytes, as far as telling a change apart goes: their length and a SHA-256 of them. */
interface Fingerprint {
  size: number;
  hash: string;
  hasher: ReturnType<typeof createHash>;
  stamp?: FileStamp;
  head: Buffer;
  tail: Buffer;
  events?: LogEvent[]; // Private snapshot, only when these events serialize to exactly the bytes on disk.
}

function makeSeen(bytes: Buffer, stamp?: FileStamp, events?: LogEvent[], prev?: Fingerprint): Fingerprint {
  const [hasher, size] = [(prev?.hasher.copy() ?? createHash("sha256")).update(bytes), (prev?.size ?? 0) + bytes.length];
  const head = prev?.head.length === SAMPLE_BYTES ? prev.head : Buffer.concat([prev?.head ?? Buffer.alloc(0), bytes], Math.min(SAMPLE_BYTES, size));
  const n = Math.min(SAMPLE_BYTES, Math.max(0, size - SAMPLE_BYTES));
  const tail = n <= bytes.length ? Buffer.from(bytes.subarray(bytes.length - n)) : Buffer.concat([prev!.tail.subarray(bytes.length - n), bytes]);
  return { size, hash: hasher.copy().digest("hex"), hasher, stamp, head, tail, events };
}
// Only the outer event array may grow. JSON omits undefined object properties but keeps array positions.
function matchesSnapshot(left: unknown, snap: unknown, depth = 0): boolean {
  if (depth > 65 || types.isProxy(left)) return false;
  if (!left || typeof left !== "object") return Object.is(left, snap);
  if (!snap || typeof snap !== "object" || Object.getPrototypeOf(left) !== Object.getPrototypeOf(snap) || "toJSON" in left) return false;
  const [array, keys] = [Array.isArray(left), Object.keys(snap)];
  if (array !== Array.isArray(snap)) return false;
  let i = 0;
  for (const name of array ? Array.prototype.keys.call(left) : Object.keys(left)) {
    const desc = Object.getOwnPropertyDescriptor(left, name);
    if (!desc || !Object.hasOwn(desc, "value")) return false;
    if ((depth === 0 && i === keys.length) || (!array && desc.value === undefined)) continue;
    if (keys[i++] !== String(name) || !matchesSnapshot(desc.value, Reflect.get(snap, name), depth + 1)) return false;
  }
  return i === keys.length;
}
const makeSnapshot = (log: readonly LogEvent[], bytes: Buffer, events = fromJSONL(bytes.toString())) =>
  log.length === events.length && matchesSnapshot(log, events) ? events : undefined;
function readAt(fd: number, length: number, position = 0) {
  const bytes = Buffer.allocUnsafe(length);
  for (let read = 0, n = 0; read < length; read += n) if ((n = fs.readSync(fd, bytes, read, length - read, position + read)) === 0) return;
  return bytes;
}
const matchesAt = (fd: number, bytes: Buffer, at = 0) => !!readAt(fd, bytes.length, at)?.equals(bytes);
const sameSamples = (fd: number, { head, tail, size }: Fingerprint) => matchesAt(fd, head) && matchesAt(fd, tail, size - tail.length);
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const matchesLog = (file: string, seen: Fingerprint, missing = false) =>
  inspect(file, (fd, pre) => sha256(fs.readFileSync(fd)) === seen.hash && unchanged(file, fd, pre), missing);
function writeDelta(file: string, fd: number, original: FileStamp, seen: Fingerprint, delta: Buffer): void {
  let written = 0;
  const write = () => {
    for (let n = 0; written < delta.length; written += n)
      if ((n = fs.writeSync(fd, delta, written, delta.length - written)) === 0) throw new Error("could not append to the session log");
    fs.fsyncSync(fd);
  };
  const rollback = () => {
    seen.stamp = undefined;
    const truncate = (target: number, stat: FileStamp) => {
      if (!sameFile(stat, original) || stat.size !== BigInt(seen.size + written)) return;
      fs.ftruncateSync(target, seen.size);
      fs.fsyncSync(target);
    };
    if (process.platform === "win32") inspect(file, truncate, undefined, O_RDWR);
    else truncate(fd, fs.fstatSync(fd, { bigint: true })); // Windows denies truncation on O_APPEND.
  };
  withCleanup(write, rollback, "rollbackError", false);
}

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

  private withSessionLock(id: string, midTask: boolean, run: Locked): boolean {
    const prefix = path.join(this.dir, `${id}.lock`);
    if (active.has(prefix)) throw busy(id);
    flushPending(prefix);
    active.add(prefix);
    const acquire = () => {
      for (const until = performance.now() + (midTask ? 2000 : 5000); ; ) {
        const top = lockGens(this.dir, id).at(-1);
        const held = top && !abandoned(top.file);
        const result = held ? undefined : take(this.dir, id, prefix, (top?.gen ?? 0) + 1, run);
        if (result !== undefined) return result;
        wait(held ? 5 : 2 + (randomBytes(1)[0] % 7));
        if (performance.now() >= until) throw busy(id);
      }
    };
    return withCleanup(acquire, () => active.delete(prefix), "unlockError");
  }
  private remember(id: string, seen: Fingerprint): void {
    const logs = seen.events && !this.seen.get(id)?.events && [...this.seen.values()].filter((s) => s.events);
    if (logs && logs.length >= 2) logs[0].events = undefined;
    this.seen.delete(id);
    this.seen.set(id, seen);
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
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    return this.withSessionLock(id, midTask, (owns) => this.saveLocked(id, log, model, created, midTask, owns));
  }
  private saveLocked(id: string, log: readonly LogEvent[], model: string, created: number, midTask: boolean, ownsLock: () => boolean): boolean {
    const seen = this.seen.get(id);
    if (seen?.events) this.remember(id, seen);
    const appended = seen && this.append(id, seen, log, midTask, ownsLock);
    if (!appended) {
      const [file, bytes] = [this.file(id), Buffer.from(toJSONL(log))];
      const nothingNew = () => seen?.hash === sha256(bytes) && this.holds(id, bytes) && ownsLock();
      const unshared = () => (statFile(file)?.nlink ?? 1n) === 1n;
      const orInPlace = !midTask && unshared();
      const still = () => !this.changed(id) && ownsLock() && (!orInPlace || unshared());
      if (appended === false || !still()) return nothingNew();
      const next = makeSeen(bytes, undefined, makeSnapshot(log, bytes));
      if (!replaceFile(file, bytes, { mode: 0o600, orInPlace, still })) return nothingNew();
      this.remember(id, next);
      const after = statFile(file);
      if (after?.isFile() && after.size === BigInt(bytes.length) && matchesLog(file, next)) next.stamp = after;
      else if (!after?.isFile() || !this.holds(id, bytes)) return false;
    }
    if (!this.swept) sweepTemporary(this.dir);
    this.swept = true;
    const prev = this.meta(id, true);
    const turns = log.filter((e) => e.type === "user" && !e.steer).length;
    if (midTask && prev?.turns === turns && prev.model === model) return !this.changed(id, true) && ownsLock();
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
    return this.writeMeta(meta, !midTask, () => !this.changed(id, true) && ownsLock());
  }
  /** Undefined asks for a whole-file rewrite, including its full check for changes. */
  private append(id: string, seen: Fingerprint, log: readonly LogEvent[], midTask: boolean, ownsLock: () => boolean): boolean | undefined {
    const { events, stamp } = seen;
    if (!events || !stamp || !matchesSnapshot(log, events)) return;
    const [file, extra] = [this.file(id), log.slice(events.length)];
    const [delta, windows] = [Buffer.from(toJSONL(extra)), process.platform === "win32" && extra.length > 0]; // Open and close can each change ctime.
    const added = makeSnapshot(extra, delta);
    if (!added) return;
    const extend = (fd: number, pre: FileStamp, before?: FileStamp) => {
      if (!before || pre.nlink > 1n || !sameStamp(pre, statFile(file)) || !sameStamp(pre, stamp, windows ? before.ctimeNs : undefined)) return;
      if (!sameSamples(fd, seen) || !ownsLock()) return false;
      if (!extra.length) return true;
      const [next, now] = [makeSeen(delta, undefined, undefined, seen), fs.fstatSync(fd, { bigint: true })];
      if (!sameStamp(now, statFile(file))) return false;
      if (!sameStamp(now, pre) || now.nlink > 1n) return;
      writeDelta(file, fd, pre, seen, delta);
      const commit = () => this.seen.set(id, next); // Even if stat or close fails, the next save can verify the flushed bytes.
      const written = withCleanup(() => fs.fstatSync(fd, { bigint: true }), commit, "cacheError", false);
      if (written.size !== BigInt(next.size)) return false;
      commit();
      return { next, written };
    };
    const result = inspect(file, extend, null, extra.length ? O_RDWR | O_APPEND : O_RDONLY, !midTask);
    if (result === null || typeof result !== "object") return result ?? undefined;
    const closed = statFile(file);
    const published = closed?.isFile() && sameStamp(closed, result.written, windows ? result.written.ctimeNs : undefined);
    if (published && inspect(file, (fd, pre) => sameStamp(pre, closed) && sameSamples(fd, result.next), false)) result.next.stamp = closed;
    else if (!matchesLog(file, result.next)) return (this.seen.set(id, seen), false);
    for (const event of added) events.push(event);
    result.next.events = events;
    return true;
  }

  private writeMeta(meta: SessionMeta, orInPlace: boolean, still: () => boolean): boolean {
    const file = path.join(this.dir, meta.id + META);
    if (regular(file) === false) throw new Error("not a regular file");
    return replaceFile(file, Buffer.from(JSON.stringify(meta) + "\n"), { mode: 0o600, orInPlace, still });
  }

  /** True when the log on disk differs from what this store last read or wrote. A log not on disk has not changed. */
  private changed(id: string, mustExist = false): boolean {
    const file = this.file(id);
    const stat = statFile(file);
    if (!stat) return mustExist; // Only a summary requires an existing log.
    const seen = this.seen.get(id);
    if (!stat.isFile() || !seen || stat.size !== BigInt(seen.size)) return true;
    if (!mustExist || !sameStamp(stat, seen.stamp)) return !matchesLog(file, seen, !mustExist);
    return !inspect(file, (fd, pre) => sameStamp(pre, stat) && sameSamples(fd, seen) && unchanged(file, fd, pre), false);
  }

  /** Whether the log on disk starts with `bytes`. */
  private holds(id: string, bytes: Buffer): boolean {
    return inspect(this.file(id), (fd, pre) => matchesAt(fd, bytes) && unchanged(this.file(id), fd, pre), false);
  }

  /** Whether the log on disk goes on from the whole of `log`: another pure added to it. */
  wentOn(id: string, log: readonly LogEvent[]): boolean {
    return !!this.continuation(id, log);
  }
  private continuation(id: string, log: readonly LogEvent[]) {
    const bytes = Buffer.from(toJSONL(log), "utf8");
    try {
      const saved = this.readStable(id);
      if (saved.bytes.length > bytes.length && saved.bytes.subarray(0, bytes.length).equals(bytes)) return saved;
    } catch (err) {
      if (code(err) !== "ENOENT") throw err;
    }
  }
  /** Only adopt the version that extends every local turn. A mismatch leaves the last saved fingerprint intact. */
  loadContinuation(id: string, log: readonly LogEvent[], onCut?: () => void): LogEvent[] | undefined {
    const saved = this.continuation(id, log);
    return saved && this.adopt(id, saved, onCut);
  }

  /** A session's sidecar, if it has been saved. */
  meta(id: string, strict = false): SessionMeta | undefined {
    try {
      const meta: SessionMeta = JSON.parse(inspect(path.join(this.dir, id + META), (fd) => fs.readFileSync(fd, "utf8"))) ?? {};
      return meta.id === id ? meta : undefined; // the file's name says whose it is
    } catch (err) {
      if (strict && code(err) !== "ENOENT" && !(err instanceof SyntaxError || err instanceof NotRegular)) throw err;
      return undefined;
    }
  }

  /** Give a saved session a name, shown in place of its first prompt. False when it has not been saved yet. */
  rename(id: string, title: string): boolean {
    const exists = () => !!statFile(this.file(id))?.isFile();
    if (!exists()) return false;
    return this.withSessionLock(id, false, (ownsLock) => {
      const meta = this.meta(id, true);
      return !!meta && this.writeMeta({ ...meta, title, named: true }, true, () => exists() && ownsLock());
    });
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
    readLog(this.readStable(id).bytes.toString("utf8"));
  }
  private readStable(id: string): { bytes: Buffer; stamp: FileStamp } {
    flushPending(path.join(this.dir, `${id}.lock`));
    const [file, hasLiveLock] = [this.file(id), () => lockGens(this.dir, id).some((g) => !abandoned(g.file))];
    const read = (fd: number, stamp: FileStamp) => ({ bytes: fs.readFileSync(fd), stamp, stable: unchanged(file, fd, stamp) });
    for (const until = performance.now() + 2000; ; wait()) {
      const log = !hasLiveLock() && inspect(file, read);
      if (log && !hasLiveLock() && log.stable && log.stamp.size === BigInt(log.bytes.length) && sameStamp(log.stamp, statFile(file))) return log;
      if (performance.now() >= until) throw busy(id);
    }
  }

  /**
   * A saved session's log; later saves of it check against what was read here. `onCut` is called when its end was
   * damaged and is left out (see readLog). Throws when it cannot be read.
   */
  load(id: string, onCut?: () => void): LogEvent[] {
    return this.adopt(id, this.readStable(id), onCut);
  }
  private adopt(id: string, { bytes, stamp }: { bytes: Buffer; stamp: FileStamp }, onCut?: () => void): LogEvent[] {
    const log = readLog(bytes.toString("utf8"), onCut);
    this.remember(id, makeSeen(bytes, stamp, bytes.equals(Buffer.from(toJSONL(log))) ? makeSnapshot(log, bytes) : undefined));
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
