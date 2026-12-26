// Replacing a file's content as a whole: a process that is killed on the way leaves the old file, never half of the new one.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** The disk can't take the data: writing in place would cost the old content and fail too. */
const DISK = new Set(["ENOSPC", "EDQUOT", "EIO"]);

export interface ReplaceOptions {
  /** Mode of a new file (POSIX); one that exists keeps its own, and its owner. */
  mode?: number;
  /**
   * When the file can't be replaced (on Windows another program has it open; a folder that takes no new files): write
   * over it in place instead of throwing. Not when the disk is full or failing.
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
  const mode = old ? old.mode & 0o777 : opts.mode;
  // The pid alone would not do: in two containers with one folder it may be the same.
  const tmp = `${target}.${process.pid}-${randomBytes(4).toString("hex")}.tmp`;
  let made = false;
  try {
    if (old) fs.accessSync(target, fs.constants.W_OK);
    const fd = fs.openSync(tmp, "wx", mode); // never readable by more people than the file
    made = true;
    try {
      if (old && process.platform !== "win32") {
        const now = fs.fstatSync(fd);
        if (now.uid !== old.uid || now.gid !== old.gid) fs.fchownSync(fd, old.uid, old.gid); // else the file changes hands
        fs.fchmodSync(fd, mode!); // what the umask took away
      }
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (!still()) {
      fs.rmSync(tmp, { force: true });
      return false;
    }
    fs.renameSync(tmp, target);
  } catch (err) {
    if (made) fs.rmSync(tmp, { force: true });
    if (!opts.orInPlace || DISK.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
    if (!still()) return false;
    fs.writeFileSync(target, data, { mode: opts.mode });
  }
  return true;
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
