// Replacing a file's content as a whole: a process that is killed on the way leaves the old file, never half of the new one.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Transient lock errors when moving the temporary file into place (e.g. antivirus or an editor on Windows). */
const LOCKED = new Set(["EBUSY", "EPERM"]);

/** Parent directory / filename-limit errors where no temporary file can be created beside the target. */
const NO_TEMP = new Set(["EACCES", "EROFS", "ENAMETOOLONG"]);

/** Short pauses (ms) between retries of a locked rename. */
const RENAME_WAIT_MS = [10, 20, 40, 80];

const PAUSE = new Int32Array(new SharedArrayBuffer(4));

function pause(ms: number): void {
  Atomics.wait(PAUSE, 0, 0, ms);
}

function errorCode(err: unknown): string {
  return err != null && typeof err === "object" && typeof (err as NodeJS.ErrnoException).code === "string"
    ? (err as NodeJS.ErrnoException).code!
    : "";
}

function hasExistingParentDir(target: string): boolean {
  try {
    return fs.statSync(path.dirname(target)).isDirectory();
  } catch {
    return false;
  }
}

function canFallbackOnTempOpen(err: unknown, target: string, tmp: string): boolean {
  const code = errorCode(err);
  if (NO_TEMP.has(code)) return true;
  // On Windows, a temporary filename longer than 255 characters fails with ENOENT even when the folder exists.
  return process.platform === "win32" && code === "ENOENT" && path.basename(tmp).length > 255 && hasExistingParentDir(target);
}

export interface ReplaceOptions {
  /** Mode of a new file (POSIX); one that exists keeps its own, and its owner. */
  mode?: number;
  /**
   * When no temporary file can be created beside the file (a folder that denies new files or a read-only mount), or a
   * file owned by another user cannot keep its owner across replacement: write over it in place instead of throwing.
   * Transient rename locks (EBUSY, EPERM) are retried atomically and never fall back to writing in place.
   */
  orInPlace?: boolean;
  /** Asked at the last moment, with the new data on the disk: false leaves the file as it is. */
  still?: () => boolean;
}

/**
 * Write `data` beside `file`, flush it to the disk and move it into place. A link stays a link: its target is
 * replaced. Something that is not a regular file (/dev/null), or a link to nothing, is written to directly. A file
 * that may not be written is not replaced either. Throws the file system's error; the old content is then untouched,
 * unless it was being written in place. Returns false when `still` said no.
 */
export function replaceFile(file: string, data: Uint8Array, opts: ReplaceOptions = {}): boolean {
  let target = file;
  let old: fs.Stats | undefined;
  try {
    target = fs.realpathSync.native(file);
    old = fs.statSync(target);
  } catch {
    old = fs.lstatSync(file, { throwIfNoEntry: false }); // a link to nothing; else a new file
  }
  const still = opts.still ?? (() => true);
  if (old && !old.isFile()) {
    if (!still()) return false;
    fs.writeFileSync(file, data, { mode: opts.mode });
    return true;
  }
  if (old) fs.accessSync(target, fs.constants.W_OK);
  const mode = old ? old.mode & 0o777 : opts.mode;
  // The pid alone would not do: in two containers with one folder it may be the same.
  const tmp = `${target}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  const writeInPlace = (): boolean => {
    if (!still()) return false;
    fs.writeFileSync(target, data, { mode: opts.mode });
    return true;
  };
  let fd: number;
  try {
    fd = fs.openSync(tmp, "wx", mode); // never readable by more people than the file
  } catch (err) {
    if (opts.orInPlace && canFallbackOnTempOpen(err, target, tmp)) return writeInPlace();
    throw err;
  }
  let keepOwnerFallback = false;
  try {
    try {
      if (old && process.platform !== "win32") {
        const now = fs.fstatSync(fd);
        if (now.uid !== old.uid || now.gid !== old.gid) {
          try {
            fs.fchownSync(fd, old.uid, old.gid); // else the file changes hands
          } catch (err) {
            if (opts.orInPlace && errorCode(err) === "EPERM") {
              keepOwnerFallback = true;
            } else {
              throw err;
            }
          }
        }
        if (!keepOwnerFallback) fs.fchmodSync(fd, mode!); // what the umask took away
      }
      if (!keepOwnerFallback) {
        fs.writeFileSync(fd, data);
        fs.fsyncSync(fd);
      }
    } finally {
      fs.closeSync(fd);
    }
    if (keepOwnerFallback) {
      fs.rmSync(tmp, { force: true });
      return writeInPlace();
    }
    for (let attempt = 0; ; attempt++) {
      if (!still()) {
        fs.rmSync(tmp, { force: true });
        return false;
      }
      try {
        fs.renameSync(tmp, target);
        return true;
      } catch (err) {
        if (!LOCKED.has(errorCode(err)) || attempt >= RENAME_WAIT_MS.length) throw err;
        pause(RENAME_WAIT_MS[attempt]!);
      }
    }
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true, maxRetries: 2, retryDelay: 10 });
    } catch (cleanupError) {
      // Keep the primary error and its code intact; preserve the cleanup failure since not every caller sweeps temporary files.
      if (err instanceof Error) {
        if (err.cause === undefined) {
          try {
            err.cause = cleanupError;
          } catch {
            // Non-extensible or read-only error object: never mask the primary error.
          }
        }
        try {
          (err as NodeJS.ErrnoException & { cleanupError?: unknown }).cleanupError = cleanupError;
        } catch {
          // Non-extensible or read-only error object: never mask the primary error.
        }
      }
    }
    throw err;
  }
}

/**
 * Remove what processes killed in the middle of replaceFile() left in `dir`: temporary files over ten minutes old, of all
 * files or of the one named `of`. Does not throw.
 */
export function sweepTemporary(dir: string, of = ""): void {
  let names: string[] = [];
  try {
    const [start, end] = of ? [`${of}.`, /^\d+(-[\da-f]{8})?\.tmp$/] : ["", /\.\d+(-[\da-f]{8})?\.tmp$/];
    names = fs.readdirSync(dir).filter((n) => n.startsWith(start) && end.test(n.slice(start.length)));
  } catch {
    // No folder yet, or one that can't be listed.
  }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      if (Date.now() - fs.statSync(file).mtimeMs > 600_000) fs.rmSync(file, { force: true });
    } catch {
      // Gone already, or in use: the next sweep.
    }
  }
}
