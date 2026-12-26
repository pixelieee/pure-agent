// Holding a file for a change of several steps (read it, change the text, write it), so that of two agents in different
// processes that edit one file neither writes over what the other did. The lock is a file in the temporary folder,
// named after the path; only those who ask for it are held back, not an editor or a command.
import { createHash } from "node:crypto";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** An edit takes milliseconds: a lock this old was left behind, also when its process number is in use again. */
const STALE_MS = 30_000;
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
    return st.isDirectory() && (uid === undefined || st.uid === uid) ? dir : undefined;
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

/** Make the file `lock` for this process. False when it is there already. */
async function take(lock: string): Promise<boolean> {
  try {
    await fsp.writeFile(lock, String(process.pid), { flag: "wx", mode: 0o600 });
    return true;
  } catch (err) {
    // On Windows, a file that is just being deleted.
    if (code(err) === "EEXIST" || code(err) === "EPERM" || code(err) === "EBUSY") return false;
    throw err;
  }
}

/** Whether the process that made `lock` is gone, or made it too long ago. False when the lock itself is gone. */
async function abandoned(lock: string): Promise<boolean> {
  try {
    const { mtimeMs } = await fsp.stat(lock);
    if (Date.now() - mtimeMs > STALE_MS) return true;
    const pid = Number(await fsp.readFile(lock, "utf8"));
    if (!pid) return false; // made, and not written yet
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return code(err) === "ESRCH";
  }
}

/** Remove a lock that was left behind. One process at a time looks and removes, so nobody removes the next one's. */
async function clear(lock: string): Promise<void> {
  const guard = `${lock}.clear`;
  if (!(await take(guard))) {
    if (await abandoned(guard)) await fsp.rm(guard, { force: true });
    return;
  }
  try {
    if (await abandoned(lock)) await fsp.rm(lock, { force: true });
  } finally {
    await fsp.rm(guard, { force: true });
  }
}

/**
 * Wait until nobody else holds `file`, and hold it. Returns what lets it go. Rejects with the signal's reason when it
 * aborts first. Where no lock can be had, as with a temporary folder that takes no files, it goes on without one.
 */
export async function lockFile(file: string, signal?: AbortSignal): Promise<() => Promise<void>> {
  const dir = await lockDir();
  if (!dir) return async () => {};
  const lock = path.join(
    dir,
    createHash("sha256")
      .update(await realName(file))
      .digest("hex"),
  );
  const until = Date.now() + STALE_MS;
  try {
    while (!(await take(lock))) {
      if (Date.now() > until) return async () => {};
      if (await abandoned(lock)) await clear(lock);
      else await delay(1 + Math.random() * RETRY_MS, undefined, { signal });
    }
  } catch {
    signal?.throwIfAborted();
    return async () => {};
  }
  return () => fsp.rm(lock, { force: true, maxRetries: 5 }).catch(() => {});
}
