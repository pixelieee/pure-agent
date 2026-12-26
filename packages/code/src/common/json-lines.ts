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

/** The same lines, read as they come and not only when the next one is asked for: `ended` settles when there are no more to come. */
export function readAhead(source: AsyncIterable<string>): { lines: AsyncGenerator<string>; ended: Promise<void> } {
  const read: string[] = [];
  let over = false;
  let wake = () => {};
  const ended = (async () => {
    for await (const line of source) {
      read.push(line);
      wake();
    }
    over = true;
    wake();
  })();
  async function* lines(): AsyncGenerator<string> {
    for (;;) {
      if (read.length) yield read.shift()!;
      else if (over) return;
      else await new Promise<void>((resolve) => (wake = resolve));
    }
  }
  return { lines: lines(), ended };
}
