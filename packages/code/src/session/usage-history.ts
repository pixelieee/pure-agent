// What the saved conversations of all projects used: tokens by day and model, and the conversations that used most. The
// logs are read from disk line by line, and only the lines that hold tokens; no conversation is opened.
import { createHash } from "node:crypto";
import { addUsage, emptyUsage, usageOf, type LogEvent, type Usage } from "@pure-agent/core";
import { linesThatStart } from "../common/log-lines.js";
import { type About, aboutOf, conversationsSince, type ConversationFiles, logsOf } from "./conversation-files.js";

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

/**
 * What one conversation used, its workers and sub-agents included. What has no time counts only when the conversation
 * began in the time asked for: else it may be from before.
 */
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
  /** Conversations left out: past the limits, or not readable. */
  cut: number;
}

/** What may be read for one answer, and how long it may take, the search for the files included. */
export interface HistoryLimits {
  bytes: number;
  ms: number;
}

const LIMITS: HistoryLimits = { bytes: 1024 ** 3, ms: 5_000 };
const MAX_TASKS = 20;
/** Past this many entries in `days`, what is left of a day stands in one without a provider and a model. */
const MAX_ROWS = 5_000;
/** Characters of a provider's or a model's name. */
const MAX_NAME = 200;
/** So many conversations are read together. */
const TOGETHER = 8;
/** How the lines begin that hold tokens: toJSONL() writes an event's type first. */
const WITH_TOKENS = ["model_response", "compaction", "done"].map((type) => `{"type":"${type}"`);

/** Tokens that a line of a log records. */
interface Spent {
  usage: Usage;
  turns: number;
  provider?: string;
  model?: string;
  time?: number;
}

/** The entry with what a damaged or foreign file may hold taken out; nothing when its four numbers are no token counts. */
function checked(usage: Partial<Usage> | undefined, turns: number, from: { provider?: unknown; model?: unknown; time?: unknown }): Spent[] {
  const { inputTokens = -1, outputTokens = -1, cacheReadTokens = -1, cacheWriteTokens = -1 } = usage ?? {};
  const counts = { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens };
  if (!Object.values(counts).every((n) => Number.isSafeInteger(n) && n >= 0)) return [];
  const name = (v: unknown) => (typeof v === "string" ? v.slice(0, MAX_NAME) : undefined);
  const time = typeof from.time === "number" && Number.isFinite(new Date(from.time).getTime()) ? from.time : undefined;
  return [{ usage: counts, turns, provider: name(from.provider), model: name(from.model), time }];
}

/** What a line records. A sub-agent stands in its caller's `done`; a worker, whose path has no number, has its own log. */
function spentIn(line: string): Spent[] {
  try {
    const e = JSON.parse(line) as LogEvent;
    if (e.type === "model_response") return checked(usageOf(e.message), 1, { ...e, model: e.message.model });
    if (e.type === "compaction") return checked(e.usage, 0, e);
    if (e.type !== "done" || !Array.isArray(e.children)) return [];
    return e.children.flatMap((c) => (/#\d+$/.test(c?.path) ? checked(c.usage, 0, c) : []));
  } catch {
    return []; // cut while it was written, or no such event
  }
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

/** A conversation with the lines of its logs that hold tokens. */
interface Read {
  files: ConversationFiles;
  about: About;
  /** Each line by a hash of it. */
  lines: { hash: string; spent: Spent[] }[];
}

async function read(files: ConversationFiles, logs: readonly string[], signal: AbortSignal): Promise<Read> {
  const about = await aboutOf(files, signal);
  const lines: Read["lines"] = [];
  for (const log of logs)
    for await (const line of linesThatStart(log, WITH_TOKENS, signal))
      lines.push({ hash: createHash("sha256").update(line).digest("base64"), spent: spentIn(line) });
  return { files, about, lines };
}

/** What one model used on one day, as far as it was added up. */
interface Row {
  origin: Pick<DayUsage, "day" | "provider" | "model">;
  usage: Usage;
  turns: number;
}

/** Adds up conversations, the latest first. */
class Totals {
  /** The lines counted so far. One that stands in two conversations is a copy: the second went on from the first. */
  private readonly counted = new Set<string>();
  private readonly rows = new Map<string, Row>();
  private readonly tasks: (TaskUsage & { all: number })[] = [];

  /** What was used from `since` on, up to `end`: a later time is a wrong one, and counts as none. */
  constructor(
    private readonly since: number,
    private readonly end: number,
  ) {}

  add({ files, about, lines }: Read): void {
    const { created } = about;
    const began = created !== undefined && created >= this.since;
    const only = created !== undefined && dayOf(created) === dayOf(files.updated) ? dayOf(created) : undefined;
    const total = emptyUsage();
    const fresh = lines.filter(({ hash }) => !this.counted.has(hash));
    for (const { usage, turns, provider, model, time } of fresh.flatMap((l) => l.spent)) {
      const known = time !== undefined && time < this.end;
      if (known && time < this.since) continue;
      const row = this.row(known ? dayOf(time) : only, provider, model);
      addUsage(usage, row.usage);
      row.turns += turns;
      if (known || began) addUsage(usage, total);
    }
    for (const { hash } of fresh) this.counted.add(hash);
    const t = tokens(total);
    if (t.input + t.output) this.tasks.push({ id: files.id, cwd: about.cwd, title: about.title, ...t, all: t.input + t.output });
  }

  private row(day?: string, provider?: string, model?: string): Row {
    const key = JSON.stringify([day, provider, model]);
    const there = this.rows.get(key);
    if (there) return there;
    if (this.rows.size >= MAX_ROWS && (provider ?? model) !== undefined) return this.row(day);
    const row: Row = { origin: { day, provider, model }, usage: emptyUsage(), turns: 0 };
    this.rows.set(key, row);
    return row;
  }

  result(): Omit<UsageHistory, "cut"> {
    this.tasks.sort((a, b) => b.all - a.all);
    return {
      days: [...this.rows.values()]
        .map(({ origin, usage, turns }) => ({ ...origin, ...tokens(usage), turns }))
        .sort((a, b) => (b.day ?? "").localeCompare(a.day ?? "") || b.input + b.output - a.input - a.output),
      tasks: this.tasks.slice(0, MAX_TASKS).map(({ all: _, ...task }) => task),
      more: this.tasks.length > MAX_TASKS,
    };
  }
}

/**
 * What was used since the start of the day `days - 1` days ago. The latest conversations are read first, until the time is
 * over or `gone` is aborted; one with more bytes than are left is passed over. Lines from before pure logged their time
 * count for the day of their conversation if it began and ended on one, and else without a day.
 */
export async function usageHistory(home: string, days: number, gone: AbortSignal, limits = LIMITS): Promise<UsageHistory> {
  const late = new AbortController();
  const timer = setTimeout(() => late.abort(new Error("the time for reading is over")), limits.ms);
  const signal = AbortSignal.any([gone, late.signal]);
  const now = new Date();
  const midnight = (after: number) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + after).getTime();
  const since = midnight(1 - days);
  const totals = new Totals(since, midnight(1));
  try {
    const { found, unread } = await conversationsSince(home, since, signal);
    let cut = unread;
    let bytes = limits.bytes;
    for (let i = 0; i < found.length; i += TOGETHER) {
      if (signal.aborted) {
        cut += found.length - i;
        break;
      }
      const some = found.slice(i, i + TOGETHER);
      const logs = await Promise.allSettled(some.map((c) => logsOf(c, signal)));
      const reads = some.map((c, n) => {
        const log = logs[n]!;
        if (log.status === "rejected" || log.value.bytes > bytes) return undefined;
        bytes -= log.value.bytes;
        return read(c, log.value.files, signal);
      });
      for (const r of await Promise.allSettled(reads)) {
        if (r.status === "fulfilled" && r.value) totals.add(r.value);
        else cut++;
      }
    }
    return { ...totals.result(), cut };
  } finally {
    clearTimeout(timer);
  }
}
