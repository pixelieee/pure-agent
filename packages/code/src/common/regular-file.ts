// Reading a file that somebody else may have put there: nothing but a regular file, as a pipe or a device may never give
// a byte, and never longer than a signal allows, as a disk in the network may not answer.
import fs from "node:fs";
import { orAborted } from "./or-aborted.js";

/** A regular file, open for reading from its start. The caller closes it. */
export interface RegularFile {
  /** Its size when it was opened, in bytes. */
  size: number;
  /** The next bytes, at most `length`; none at the end. Throws the signal's reason once that is aborted. */
  read(length: number): Promise<Buffer>;
  /** Never throws, and does not wait for a read that hangs. */
  close(): Promise<void>;
}

/** Without it, opening a pipe waits for somebody who writes to it. Windows has no such flag, and no pipes among its files. */
const NO_WAIT = fs.constants.O_NONBLOCK ?? 0;

/** Opens a file. Throws when it is no regular file or can't be opened, and the signal's reason once that is aborted. */
export async function openRegular(file: string, signal: AbortSignal): Promise<RegularFile> {
  const opening = fs.promises.open(file, fs.constants.O_RDONLY | NO_WAIT);
  const close = async () => {
    const closed = opening.then((handle) => handle.close()).catch(() => {});
    if (!signal.aborted) await closed;
  };
  try {
    const handle = await orAborted(opening, signal);
    const stat = await orAborted(handle.stat(), signal);
    if (!stat.isFile()) throw new Error("not a regular file");
    const read = async (length: number) => {
      const bytes = Buffer.allocUnsafe(length);
      const { bytesRead } = await orAborted(handle.read(bytes, 0, length, null), signal);
      return bytes.subarray(0, bytesRead);
    };
    return { size: stat.size, read, close };
  } catch (err) {
    await close();
    throw err;
  }
}
