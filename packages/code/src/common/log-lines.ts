// Reading some lines of a large JSON Lines file, without holding the rest of it.
import { openRegular } from "./regular-file.js";

/** A line longer than this many bytes is not read: parsing one can't be interrupted. */
const MAX_LINE = 8 * 1024 * 1024;
/** How much is read at once, in bytes. */
const PART = 256 * 1024;

/**
 * The lines of a file that begin with one of `starts`, one after the other, up to the size that the file has at first.
 * Throws when it is no regular file or can't be read, when such a line is too long, and once the signal is aborted.
 */
export async function* linesThatStart(file: string, starts: readonly string[], signal: AbortSignal): AsyncGenerator<string> {
  const heads = starts.map((s) => Buffer.from(s));
  const longest = Math.max(...heads.map((h) => h.length));
  /** The parts of the line being read, unless it is one to skip. */
  let parts: Buffer[] = [];
  let size = 0;
  let is: "unknown" | "wanted" | "skipped" = "unknown";
  const decided = (): typeof is => {
    const head = Buffer.concat(parts);
    return heads.some((h) => head.subarray(0, h.length).equals(h)) ? "wanted" : "skipped";
  };
  const from = await openRegular(file, signal);
  try {
    for (let left = from.size; left > 0; ) {
      const chunk = await from.read(Math.min(PART, left));
      if (!chunk.length) break; // shorter by now
      left -= chunk.length;
      for (let at = 0; at < chunk.length; ) {
        const newline = chunk.indexOf(10, at);
        const end = newline < 0 ? chunk.length : newline;
        if (is !== "skipped") {
          parts.push(chunk.subarray(at, end));
          size += end - at;
          if (is === "unknown" && (size >= longest || newline >= 0)) is = decided();
          if (is === "wanted" && size > MAX_LINE) throw new Error("a line is too long");
        }
        if (newline >= 0 && is === "wanted") yield Buffer.concat(parts).toString("utf8");
        if (newline >= 0 || is === "skipped") [parts, size] = [[], 0];
        if (newline >= 0) is = "unknown";
        at = end + 1;
      }
    }
  } finally {
    await from.close();
  }
  if (is === "unknown") is = decided();
  if (is === "wanted") yield Buffer.concat(parts).toString("utf8");
}
