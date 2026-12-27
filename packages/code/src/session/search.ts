// Finding words in saved conversations. There is no index: the logs are read one after the other, newest first, and only
// those that have the words are parsed. Prompts and answers are searched, and names; what tools were given and gave is not.
import fs from "node:fs/promises";
import { ownText } from "../common/blocks.js";
import { readLog } from "./saved-log.js";
import { replay, type SessionMeta, type SessionStore } from "./store.js";

/** How much of a log is read, from its start: places are counted from there. */
const MAX_BYTES = 32 * 1024 * 1024;
/** Characters of a line around the words. */
const BEFORE = 60;
const LINE = 200;

/** A conversation that has the words. */
export interface SearchHit extends Pick<SessionMeta, "id" | "cwd" | "title" | "updated"> {
  /** Who says them, in the newest message that has them all; `title` when only the conversation's name does. */
  role: "user" | "assistant" | "title";
  /** That message's place in replay(log, Infinity, true); not there for a title. */
  event?: number;
  /** Text around the words, on one line. */
  line: string;
  /** Where the words are in `line`: [start, end) in UTF-16 units. */
  marks: [number, number][];
}

export interface SearchResult {
  hits: SearchHit[];
  /** The limit was reached before every conversation was read. */
  more: boolean;
  /** Conversations of which only the start was searched: their logs are very long. */
  cut: number;
}

const escaped = (text: string) => text.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const patternOf = (words: readonly string[], flags: string) => new RegExp(words.map(escaped).join("|"), flags);

/** The part of `text` around the longest of the words, and where they are in it. */
function lineOf(text: string, words: readonly string[]): Pick<SearchHit, "line" | "marks"> {
  const longest = words.reduce((a, b) => (b.length > a.length ? b : a));
  const flat = text.replace(/\s+/g, " ").trim();
  const at = flat.search(patternOf([longest], "iu"));
  let from = Math.max(0, at - BEFORE);
  const space = flat.indexOf(" ", from);
  if (from && space >= 0 && space < at) from = space + 1; // from the start of a word
  const line = flat.slice(from, from + LINE).replace(/^[\udc00-\udfff]|[\ud800-\udbff]$/g, "");
  const all = patternOf(
    [...words].sort((a, b) => b.length - a.length),
    "giu",
  );
  return { line, marks: [...line.matchAll(all)].map((m) => [m.index, m.index + m[0].length]) };
}

/** The start of a file, as text, and whether that is not all of it. */
async function startOf(file: string): Promise<{ text: string; cut: boolean }> {
  const handle = await fs.open(file);
  try {
    const { size } = await handle.stat();
    const bytes = Buffer.alloc(Math.min(size, MAX_BYTES));
    const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
    return { text: bytes.toString("utf8", 0, bytesRead), cut: size > MAX_BYTES };
  } finally {
    await handle.close();
  }
}

/** The newest message that has every word. */
function messageIn(text: string, has: (text: string) => boolean): { role: "user" | "assistant"; event: number; text: string } | undefined {
  const events = replay(readLog(text), Infinity, true);
  for (let event = events.length - 1; event >= 0; event--) {
    const e = events[event]!;
    const role = e.type === "user" ? "user" : e.type === "text" ? "assistant" : undefined;
    const said = role === "user" ? ownText(e.content as Parameters<typeof ownText>[0]) : role ? (e.delta as string) : "";
    if (role && has(said)) return { role, event, text: said };
  }
  return undefined;
}

/**
 * The conversations of these stores in which one message, or the name, has every word of `text`, in any case; newest first,
 * at most `limit`. A log that can't be read is passed over. Throws the signal's reason once it is aborted.
 */
export async function searchSessions(stores: readonly SessionStore[], text: string, limit: number, signal: AbortSignal): Promise<SearchResult> {
  const words = [...new Set(text.trim().split(/\s+/))];
  const patterns = words.map((w) => patternOf([w], "iu"));
  const has = (s: string) => patterns.every((p) => p.test(s));
  // In the file the words are written as JSON.
  const raw = words.map((w) => patternOf([JSON.stringify(w).slice(1, -1)], "iu"));
  const all = [...new Map(stores.map((s) => [s.dir, s])).values()].flatMap((store) => store.list().map((meta) => ({ store, meta })));
  all.sort((a, b) => b.meta.updated - a.meta.updated);
  const found: SearchResult = { hits: [], more: false, cut: 0 };
  for (const { store, meta } of all) {
    signal.throwIfAborted();
    if (found.hits.length === limit) return { ...found, more: true };
    const { id, cwd, title, updated } = meta;
    let message: ReturnType<typeof messageIn>;
    try {
      const start = await startOf(store.file(id));
      if (start.cut) found.cut++;
      if (raw.every((p) => p.test(start.text))) message = messageIn(start.text, has);
    } catch {
      // Damaged, or gone meanwhile: its name still counts.
    }
    if (message) found.hits.push({ id, cwd, title, updated, role: message.role, event: message.event, ...lineOf(message.text, words) });
    else if (has(title)) found.hits.push({ id, cwd, title, updated, role: "title", ...lineOf(title, words) });
  }
  signal.throwIfAborted();
  return found;
}
