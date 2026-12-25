// Replacing a file's content as a whole: a process that is killed on the way leaves the old file, never half of the new one.
import fs from "node:fs";

/** The disk can't take the data: writing in place would cost the old content and fail too. */
const DISK = new Set(["ENOSPC", "EDQUOT", "EIO"]);

export interface ReplaceOptions {
  /** Mode of a new file (POSIX); one that exists keeps its own. */
  mode?: number;
  /**
   * When the file can't be replaced (on Windows another program has it open; a folder that takes no new files): write
   * over it in place instead of throwing. Not when the disk is full or failing.
   */
  orInPlace?: boolean;
}

/**
 * Write `data` beside `file`, flush it to the disk and move it into place. A link stays a link: its target is
 * replaced. Something that is not a regular file (/dev/null) is written to directly. Throws the file system's error;
 * the old content is then untouched, unless it was being written in place.
 */
export function replaceFile(file: string, data: Uint8Array, opts: ReplaceOptions = {}): void {
  let target = file;
  let old: fs.Stats | undefined;
  try {
    target = fs.realpathSync.native(file);
    old = fs.statSync(target);
  } catch {
    // A new file.
  }
  if (old && !old.isFile()) return fs.writeFileSync(file, data);
  const tmp = `${target}.${process.pid}.tmp`;
  let made = false;
  try {
    const fd = fs.openSync(tmp, "w", opts.mode);
    made = true;
    try {
      fs.writeFileSync(fd, data);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (old && process.platform !== "win32") fs.chmodSync(tmp, old.mode & 0o777);
    fs.renameSync(tmp, target);
  } catch (err) {
    if (made) fs.rmSync(tmp, { force: true });
    if (!opts.orInPlace || DISK.has((err as NodeJS.ErrnoException).code ?? "")) throw err;
    fs.writeFileSync(target, data, { mode: opts.mode });
  }
}
