// What the saved conversations of all projects used: tokens by day and model, and the conversations that used most. The
// logs are read from disk line by line, and only the lines that hold tokens; no conversation is opened.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { addUsage, emptyUsage, usageOf, type LogEvent, type Usage } from "@pure-agent/core";
import { linesThatStart } from "../common/log-lines.js";
import { savedIn, type SessionMeta } from "./store.js";

/** Tokens as a client gets them: `input` has those read from and written to the prompt cache in it. */
interface Tokens {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** What one model used on one day. A field is missing where the logs do not say it. */
export interface DayUsage extends Tokens {
  /** `2026-12-27`, in the local time zone. */
  day?: string;
  provider?: string;
  model?: string;
  /** Model turns of conversations and workers; sub-agents and summaries add tokens only. */
  turns: number;
}

/** What one conversation used, its workers and sub-agents included. */
export interface TaskUsage extends Tokens {
  id: string;
  cwd: string;
  title: string;
}

export interface UsageHistory {
  /** The latest day first, then those without a day. */
  days: DayUsage[];
  /** The conversations that used most, the largest first. */
  tasks: TaskUsage[];
  /** There are more conversations than `tasks` has. */
  more: boolean;
  /** Conversations left out: past the limits, the oldest of them, or not readable. */
  cut: number;
}

/** What may be read for one answer. */
export interface HistoryLimits {
  bytes: number;
  ms: number;
}

const LIMITS: HistoryLimits = { bytes: 1024 ** 3, ms: 5_000 };
const MAX_TASKS = 20;
/** How the lines begin that hold tokens: toJSONL() writes an event's type first. */
const WITH_TOKENS = ["model_response", "compaction", "done"].map((type) => `{"type":"${type}"`);

/** The limits are reached, or nobody waits for the answer. */
class Enough extends Error {}

/** Tokens that a line of a log records. */
interface Spent {
  usage: Usage;
  turns: number;
  provider?: string;
  model?: string;
  time?: number;
}

/** The same with what a damaged or foreign file may hold taken out. */
function checked({ usage, turns, provider, model, time }: Spent): Spent | undefined {
  if (!Object.values(usage).every((n) => Number.isFinite(n) && n >= 0)) return undefined;
  const text = (v: unknown) => (typeof v === "string" ? v : undefined);
  return { usage, turns, provider: text(provider), model: text(model), time: Number.isFinite(time) ? time : undefined };
}

/** What an event records. A sub-agent stands in its caller's `done`; a worker, whose path has no number, has its own log. */
function spentIn(e: LogEvent): Spent[] {
  if (e.type === "model_response") return [{ usage: usageOf(e.message), turns: 1, provider: e.provider, model: e.message.model, time: e.time }];
  if (e.type === "compaction") return e.usage ? [{ usage: e.usage, turns: 0, provider: e.provider, model: e.model, time: e.time }] : [];
  if (e.type !== "done") return [];
  return (e.children ?? [])
    .filter((c) => /#\d+$/.test(c.path))
    .map(({ usage, provider, model, time }) => ({ usage, turns: 0, provider, model, time }));
}

const dayOf = (time: number): string => {
  const d = new Date(time);
  const two = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
};

const tokens = (u: Usage): Tokens => ({
  input: u.inputTokens + u.cacheReadTokens + u.cacheWriteTokens,
  output: u.outputTokens,
  cacheRead: u.cacheReadTokens,
  cacheWrite: u.cacheWriteTokens,
});

/** The log of a conversation, and those of its workers. */
async function logsOf(dir: string, id: string): Promise<string[]> {
  const swarm = path.join(dir, `${id}.swarm`);
  const workers = await fs.promises.readdir(swarm).catch(() => []);
  return [path.join(dir, `${id}.jsonl`), ...workers.filter((f) => f.endsWith(".jsonl")).map((f) => path.join(swarm, f))];
}

/**
 * What was used since the start of the day `days - 1` days ago. The newest conversations are read first, until the limits
 * are reached. Lines from before pure logged their time count for the day of their conversation if it began and ended on
 * one, and else without a day, if it was last saved in that time.
 */
export async function usageHistory(home: string, days: number, signal: AbortSignal, limits = LIMITS): Promise<UsageHistory> {
  const since = new Date();
  since.setHours(0, 0, 0, 0);
  since.setDate(since.getDate() - (days - 1));
  const root = path.join(home, "sessions");
  const projects = await fs.promises.readdir(root).catch(() => []);
  const saved = projects
    .flatMap((p) => savedIn(path.join(root, p)).map((meta) => ({ dir: path.join(root, p), meta })))
    .filter(({ meta }) => meta.updated >= since.getTime())
    .sort((a, b) => b.meta.updated - a.meta.updated);

  const until = Date.now() + limits.ms;
  let bytes = limits.bytes;
  const onBytes = (n: number) => {
    bytes -= n;
    if (bytes < 0 || Date.now() >= until || signal.aborted) throw new Enough();
  };
  /** The lines counted so far. One that stands in two conversations is a copy: the second went on from the first. */
  const counted = new Set<string>();
  const rows = new Map<string, { origin: Pick<DayUsage, "day" | "provider" | "model">; usage: Usage; turns: number }>();
  const tasks: (TaskUsage & { all: number })[] = [];
  let cut = 0;

  const read = async (dir: string, meta: SessionMeta) => {
    const mine = new Set<string>();
    const spent: Spent[] = [];
    for (const file of await logsOf(dir, meta.id))
      for await (const line of linesThatStart(file, WITH_TOKENS, onBytes)) {
        const key = createHash("sha256").update(line).digest("base64");
        if (counted.has(key)) continue;
        mine.add(key);
        try {
          spent.push(...spentIn(JSON.parse(line) as LogEvent).flatMap((s) => checked(s) ?? []));
        } catch {
          // A line that was cut while it was written.
        }
      }
    return { mine, spent };
  };

  for (const [i, { dir, meta }] of saved.entries()) {
    let found: Awaited<ReturnType<typeof read>>;
    try {
      found = await read(dir, meta);
    } catch (err) {
      if (err instanceof Enough) {
        cut += saved.length - i;
        break;
      }
      cut++;
      continue;
    }
    for (const key of found.mine) counted.add(key);
    const [first, last] = [dayOf(meta.created), dayOf(meta.updated)];
    const total = emptyUsage();
    for (const { usage, turns, provider, model, time } of found.spent) {
      if (time !== undefined && time < since.getTime()) continue;
      const day = time !== undefined ? dayOf(time) : first === last ? first : undefined;
      const key = JSON.stringify([day, provider, model]);
      const row = rows.get(key) ?? { origin: { day, provider, model }, usage: emptyUsage(), turns: 0 };
      rows.set(key, row);
      addUsage(usage, row.usage);
      row.turns += turns;
      addUsage(usage, total);
    }
    const t = tokens(total);
    if (t.input + t.output) tasks.push({ id: meta.id, cwd: meta.cwd, title: meta.title, ...t, all: t.input + t.output });
  }

  tasks.sort((a, b) => b.all - a.all);
  return {
    days: [...rows.values()]
      .map(({ origin, usage, turns }) => ({ ...origin, ...tokens(usage), turns }))
      .sort((a, b) => (b.day ?? "").localeCompare(a.day ?? "") || b.input + b.output - a.input - a.output),
    tasks: tasks.slice(0, MAX_TASKS).map(({ all: _, ...task }) => task),
    more: tasks.length > MAX_TASKS,
    cut,
  };
}
