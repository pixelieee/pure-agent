// Holding a file for a change of several steps (read it, change the text, write it), so that of two agents in different
// processes that edit one file neither writes over what the other did. The lock is a file in the temporary folder,
// named after the path; only those who ask for it are held back, not an editor or a command.
import { createHash, randomUUID } from "node:crypto";
import fsp, { type FileHandle } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** An edit takes milliseconds: a lock this old was left behind, also when its process number is in use again. */
const STALE_MS = 30_000;
/** A lock is written as soon as it is made: one that is empty for longer was left behind as well. */
const UNWRITTEN_MS = 2_000;
/** How many times in a row the system may refuse a lock that is not there before the change goes on without one. */
const MAX_REFUSED = 10;
/** How long to wait between two tries, at most. */
const RETRY_MS = 20;

const code = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;

/** The user's own folder for the locks; undefined when there is none that can be trusted, and nothing is locked then. */
async function lockDir(): Promise<string | undefined> {
  const uid = process.getuid?.();
  const dir = path.join(os.tmpdir(), uid === undefined ? "pure-locks" : `pure-locks-${uid}`);
  try {
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const st = await fsp.lstat(dir);
    return st.isDirectory() && (uid === undefined || (st.uid === uid && (st.mode & 0o077) === 0)) ? dir : undefined;
  } catch {
    return undefined;
  }
}

/** One name for a file, also through links, and also before it is there. */
async function realName(file: string): Promise<string> {
  const real =
    (await fsp.realpath(file).catch(() => undefined)) ??
    path.join(await fsp.realpath(path.dirname(file)).catch(() => path.dirname(file)), path.basename(file));
  return process.platform === "linux" ? real : real.toLowerCase();
}

/** A lock that this process has made; `release` removes it, unless it is another's by now. */
interface Held {
  release(): Promise<void>;
}

/**
 * Make the file `lock` for this process. "taken" when it is there already; "refused" when the system does not let it be made,
 * which on Windows is also so while another is being deleted. Throws, and leaves no file, when it can't be written.
 */
async function take(lock: string): Promise<Held | "taken" | "refused"> {
  const mine = `${process.pid} ${randomUUID()}`;
  let file: FileHandle;
  try {
    file = await fsp.open(lock, "wx", 0o600);
  } catch (err) {
    if (code(err) === "EEXIST") return "taken";
    if (code(err) === "EPERM" || code(err) === "EBUSY") return "refused";
    throw err;
  }
  try {
    await file.writeFile(mine);
    await file.close();
  } catch (err) {
    await file.close().catch(() => {});
    await remove(lock);
    throw err;
  }
  // A process that was held up before it wrote may have lost the lock to the next one meanwhile. One that can't be read is there.
  const now = await fsp.readFile(lock, "utf8").catch((err) => (code(err) === "ENOENT" ? undefined : mine));
  if (now !== mine) return "taken";
  const release = async () => {
    // One that was held for too long is the next one's now.
    if ((await fsp.readFile(lock, "utf8").catch(() => undefined)) === mine) await remove(lock);
  };
  return { release };
}

const remove = (file: string): Promise<void> => fsp.rm(file, { force: true, maxRetries: 5 }).catch(() => {});

const isThere = (file: string): Promise<boolean> =>
  fsp.stat(file).then(
    () => true,
    (err) => code(err) !== "ENOENT",
  );

/** Whether the process that made `lock` is gone, or made it too long ago. False when the lock itself is gone. */
async function abandoned(lock: string): Promise<boolean> {
  try {
    const age = Math.abs(Date.now() - (await fsp.stat(lock)).mtimeMs); // the clock may have been set back
    if (age > STALE_MS) return true;
    const pid = Number((await fsp.readFile(lock, "utf8")).split(" ")[0]);
    if (!pid) return age > UNWRITTEN_MS;
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return code(err) === "ESRCH";
  }
}

/** Remove a lock that was left behind. One process at a time looks and removes, so nobody removes the next one's. */
async function clear(lock: string): Promise<void> {
  const file = `${lock}.clear`;
  const guard = await take(file);
  if (typeof guard === "string") {
    if (await abandoned(file)) await remove(file);
    return;
  }
  try {
    if (await abandoned(lock)) await remove(lock);
  } finally {
    await guard.release();
  }
}

/**
 * Wait until nobody else holds `file`, and hold it. Returns what lets it go. Rejects with the signal's reason when it
 * aborts first. Where no lock can be had, as with a temporary folder that takes no files, it goes on without one.
 */
export async function lockFile(file: string, signal?: AbortSignal): Promise<() => Promise<void>> {
  const none = async () => {};
  const dir = await lockDir();
  if (!dir) return none;
  const lock = path.join(
    dir,
    createHash("sha256")
      .update(await realName(file))
      .digest("hex"),
  );
  const until = performance.now() + STALE_MS;
  let refused = 0;
  try {
    while (performance.now() <= until) {
      const got = await take(lock);
      if (typeof got !== "string") return got.release;
      if (got === "taken") refused = 0;
      else if (!(await isThere(lock)) && ++refused > MAX_REFUSED) return none;
      if (await abandoned(lock)) await clear(lock);
      await delay(1 + Math.random() * RETRY_MS, undefined, { signal });
    }
  } catch {
    signal?.throwIfAborted();
  }
  return none;
}
