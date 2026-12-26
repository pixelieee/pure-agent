// Reading some lines of a large JSON Lines file, without holding the rest of it.
import fs from "node:fs";

/** A line longer than this is not read. */
const MAX_LINE = 64 * 1024 * 1024;

/**
 * The lines of a file that begin with one of `starts`, one after the other. `onBytes` is called with the size of each part
 * that was read, and stops the reading by throwing. Throws too when the file cannot be read, or a line is too long.
 */
export async function* linesThatStart(file: string, starts: readonly string[], onBytes: (n: number) => void): AsyncGenerator<string> {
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
  for await (const chunk of fs.createReadStream(file, { highWaterMark: 256 * 1024 }) as AsyncIterable<Buffer>) {
    onBytes(chunk.length);
    for (let from = 0; from < chunk.length; ) {
      const at = chunk.indexOf(10, from);
      const end = at < 0 ? chunk.length : at;
      if (is !== "skipped") {
        parts.push(chunk.subarray(from, end));
        size += end - from;
        if (size > MAX_LINE) throw new Error("a line is too long");
        if (is === "unknown" && (size >= longest || at >= 0)) is = decided();
      }
      if (at >= 0 && is === "wanted") yield Buffer.concat(parts).toString("utf8");
      if (at >= 0 || is === "skipped") [parts, size] = [[], 0];
      if (at >= 0) is = "unknown";
      from = end + 1;
    }
  }
  if (is === "unknown") is = decided();
  if (is === "wanted") yield Buffer.concat(parts).toString("utf8");
}
