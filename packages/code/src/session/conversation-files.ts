// The files of the saved conversations of all projects, for reading what they hold without opening one. Unlike a
// SessionStore, which reads one project's folder at once, this lets others get their turn and stops at a signal: there
// can be thousands of them.
import fs from "node:fs";
import path from "node:path";
import { orAborted } from "../common/or-aborted.js";
import { openRegular } from "../common/regular-file.js";
import { META, sessionTitle } from "./store.js";

const LOG = ".jsonl";
/** So many files are looked at together. */
const TOGETHER = 32;
/** A larger sidecar is damaged. */
const MAX_META = 1024 * 1024;
/** Characters of a directory's path. */
const MAX_CWD = 4_096;

/** A saved conversation, as its files show it from outside. */
export interface ConversationFiles {
  id: string;
  /** The folder of its project. */
  dir: string;
  /** When it was last saved, in ms since 1970. */
  updated: number;
  /** It had a swarm, whose workers have logs of their own. */
  swarm: boolean;
}

/** What its sidecar says, as far as that is sound. */
export interface About {
  cwd: string;
  title: string;
  /** When it was started, in ms since 1970. */
  created?: number;
}

const code = (err: unknown) => (err as NodeJS.ErrnoException).code;

/** The names in a folder; none when it is not there, or is no folder. */
const namesIn = (dir: string): Promise<string[]> =>
  fs.promises.readdir(dir).catch((err) => {
    if (code(err) === "ENOENT" || code(err) === "ENOTDIR") return [];
    throw err;
  });

/** Calls `look` for each item, some together. Throws the signal's reason once that is aborted. */
async function forEach<T>(items: readonly T[], signal: AbortSignal, look: (item: T) => Promise<void>): Promise<void> {
  for (let i = 0; i < items.length; i += TOGETHER) await orAborted(Promise.all(items.slice(i, i + TOGETHER).map(look)), signal);
}

/**
 * The conversations of all projects that were saved since a time, the latest first. `unread`: how many more there are, or
 * may be, that can't be looked at. Once the signal is aborted, that is all of them, and at least one.
 */
export async function conversationsSince(home: string, since: number, signal: AbortSignal): Promise<{ found: ConversationFiles[]; unread: number }> {
  const root = path.join(home, "sessions");
  const all: Omit<ConversationFiles, "updated">[] = [];
  const found: ConversationFiles[] = [];
  let unread = 0;
  try {
    await forEach(await orAborted(namesIn(root), signal), signal, async (project) => {
      const dir = path.join(root, project);
      const names = new Set(await namesIn(dir).catch(() => (unread++, [])));
      for (const name of names) {
        const id = name.slice(0, -LOG.length);
        // One without a sidecar is not listed anywhere: somebody deleted that.
        if (name.endsWith(LOG) && names.has(`${id}${META}`)) all.push({ id, dir, swarm: names.has(`${id}.swarm`) });
      }
    });
    await forEach(all, signal, async (c) => {
      try {
        const stat = await fs.promises.stat(path.join(c.dir, `${c.id}${LOG}`));
        if (stat.mtimeMs < since) return;
        if (stat.isFile()) found.push({ ...c, updated: stat.mtimeMs });
        else unread++;
      } catch (err) {
        if (code(err) !== "ENOENT") unread++;
      }
    });
  } catch (err) {
    if (signal.aborted) return { found: [], unread: Math.max(1, all.length) };
    throw err;
  }
  return { found: found.sort((a, b) => b.updated - a.updated), unread };
}

/** The logs of a conversation and of its workers, and their size in all, in bytes. Throws when one is no regular file. */
export async function logsOf(c: ConversationFiles, signal: AbortSignal): Promise<{ files: string[]; bytes: number }> {
  const swarm = path.join(c.dir, `${c.id}.swarm`);
  const workers = c.swarm ? await orAborted(namesIn(swarm), signal) : [];
  const files = [path.join(c.dir, `${c.id}${LOG}`), ...workers.filter((f) => f.endsWith(LOG)).map((f) => path.join(swarm, f))];
  let bytes = 0;
  await forEach(files, signal, async (file) => {
    const stat = await fs.promises.stat(file);
    if (!stat.isFile()) throw new Error("not a regular file");
    bytes += stat.size;
  });
  return { files, bytes };
}

/** What the sidecar says of a conversation. Throws when it can't be read, or is not that one's. */
export async function aboutOf(c: ConversationFiles, signal: AbortSignal): Promise<About> {
  const file = await openRegular(path.join(c.dir, `${c.id}${META}`), signal);
  let text = "";
  try {
    if (file.size > MAX_META) throw new Error("the sidecar is too long");
    text = file.size ? (await file.read(file.size)).toString("utf8") : "";
  } finally {
    await file.close();
  }
  const meta = JSON.parse(text) as { id?: unknown; cwd?: unknown; title?: unknown; created?: unknown } | null;
  if (meta?.id !== c.id) throw new Error("another conversation's sidecar");
  const { cwd, title, created } = meta;
  return {
    cwd: typeof cwd === "string" ? cwd.slice(0, MAX_CWD) : "",
    title: typeof title === "string" ? sessionTitle(title) : "",
    ...(typeof created === "number" && Number.isFinite(created) ? { created } : {}),
  };
}
