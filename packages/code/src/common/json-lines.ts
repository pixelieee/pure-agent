// JSON lines on a stream: one object per line, as --json and --rpc write them and --rpc reads them.
import type { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

/**
 * One object as a line. U+2028 and U+2029 are escaped: JSON allows them as they are, but many line readers, Node's
 * readline among them, end a line there.
 */
export const jsonLine = (obj: object): string =>
  `${JSON.stringify(obj).replace(/[\u2028\u2029]/g, (ch) => (ch === "\u2028" ? "\\u2028" : "\\u2029"))}\n`;

/** The lines of a stream, split at \n only, so any other character may stand in a JSON string. A stream that breaks just ends. */
export async function* readLines(stream: Readable): AsyncGenerator<string> {
  const decoder = new StringDecoder("utf8");
  /** The line so far, in pieces: a long one arrives in many chunks. */
  let parts: string[] = [];
  try {
    for await (const chunk of stream) {
      const pieces = (typeof chunk === "string" ? chunk : decoder.write(chunk as Buffer)).split("\n");
      for (const piece of pieces.slice(0, -1)) {
        parts.push(piece);
        const line = parts.join("");
        parts = [];
        yield line;
      }
      parts.push(pieces.at(-1)!);
    }
  } catch {
    // The other side is gone: what it had finished writing was read.
  }
  const rest = parts.join("") + decoder.end();
  if (rest) yield rest;
}
