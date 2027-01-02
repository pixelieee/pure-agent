// Record model requests separately from the agent transcript. Replay prices without rerunning a task.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { ModelMessage, Provider } from "@pure-agent/core";
import { writeJson } from "./common.js";

interface Packet {
  task: string;
  turn: number;
  call_id: string;
  parent_call_id: string | null;
  model: string;
  start: number;
  ttft: number | null;
  end: number;
  status: string;
  usage?: (ModelMessage["usage"] & { cache_creation?: { ephemeral_5m_input_tokens: number; ephemeral_1h_input_tokens: number } | null }) | null;
  input_includes_cache?: "read" | "write" | "both";
}

/** Append one packet per sample and reported retry to dir/log.jsonl. Only streaming text and thinking establish a first-token time. */
export function recordRequests(provider: Provider, dir: string, task: string, parent: string | null = null): Provider {
  return {
    name: provider.name,
    listModels: provider.listModels?.bind(provider),
    warm: provider.warm?.bind(provider),
    async sample(req, ctx) {
      let start = Date.now();
      let ttft: number | null = null;
      function finish(status: string, message?: ModelMessage) {
        const packet: Packet = {
          task,
          turn: req.turn ?? 1,
          call_id: randomUUID(),
          parent_call_id: parent,
          model: message?.model || req.model,
          start,
          ttft,
          end: Date.now(),
          status,
          usage: message?.usage ?? null,
        };
        fs.appendFileSync(path.join(dir, "log.jsonl"), JSON.stringify(packet) + "\n");
      }
      let message: ModelMessage | undefined;
      try {
        message = await provider.sample(req, {
          signal: ctx.signal,
          emit(event) {
            if (event.type === "retry") {
              finish("retry");
              start = Date.now();
              ttft = null;
            } else if ((event.type === "text" || event.type === "thinking") && event.delta) ttft ??= Date.now();
            ctx.emit(event);
          },
        });
        return message;
      } finally {
        finish(message ? "ok" : "error", message);
      }
    },
  };
}

type Rates = Record<string, number>;
interface Pricing {
  version: string;
  date: string;
  unit: "USD/MTok";
  models: Record<string, Rates>;
}

const count = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
const name = (s: unknown): s is string => typeof s === "string" && !!s.trim();

function packets(dir: string) {
  const seen = new Map<string, Packet>();
  for (const [index, line] of fs.readFileSync(path.join(dir, "log.jsonl"), "utf8").split("\n").entries()) {
    if (!line.trim()) continue;
    let p: Packet;
    try {
      p = JSON.parse(line);
    } catch {
      throw new Error(`Invalid JSON in log.jsonl line ${index + 1}`);
    }
    if (
      !name(p?.task) ||
      !count(p.turn) ||
      !name(p.call_id) ||
      !(p.parent_call_id === null || name(p.parent_call_id)) ||
      !name(p.model) ||
      !name(p.status) ||
      !count(p.start) ||
      !count(p.end) ||
      p.end < p.start ||
      !(p.ttft === null || (count(p.ttft) && p.ttft >= p.start && p.ttft <= p.end)) ||
      !(p.input_includes_cache === undefined || ["read", "write", "both"].includes(p.input_includes_cache))
    )
      throw new Error(`Invalid packet in log.jsonl line ${index + 1}`);
    if (seen.has(p.call_id) && !isDeepStrictEqual(seen.get(p.call_id), p)) throw new Error(`Conflicting call_id in log.jsonl line ${index + 1}`);
    seen.set(p.call_id, p);
  }
  return seen.values();
}

function measure({ usage: u, input_includes_cache: includes }: Packet, rates?: Rates) {
  if (!u || !count(u.input_tokens) || !count(u.output_tokens) || !count(u.cache_read_input_tokens) || !count(u.cache_creation_input_tokens)) return;
  const cache_read = u.cache_read_input_tokens;
  const cache_write = u.cache_creation_input_tokens;
  let uncached_input = u.input_tokens;
  if (includes === "both" || includes === "read") uncached_input -= cache_read;
  if (includes === "both" || includes === "write") uncached_input -= cache_write;
  if (uncached_input < 0) return;
  const tokens = { uncached_input, cache_read, cache_write, output: u.output_tokens };
  const bill: Rates = { ...tokens };
  if (u.cache_creation != null) {
    const { ephemeral_5m_input_tokens: short, ephemeral_1h_input_tokens: long } = u.cache_creation;
    if (!count(short) || !count(long) || short + long !== cache_write) return;
    delete bill.cache_write;
    if (short) bill.cache_write_5m = short;
    if (long) bill.cache_write_1h = long;
  }
  let microUsd = 0;
  for (const [key, n] of Object.entries(bill)) {
    if (n === 0) continue;
    const price = rates?.[key];
    if (price === undefined || !Number.isFinite(price) || price < 0) return { tokens };
    microUsd += n * price;
  }
  return { tokens, microUsd: Number.isFinite(microUsd) ? microUsd : undefined };
}

function percentiles(ms: number[]) {
  ms.sort((a, b) => a - b);
  const at = (q: number) => (ms.length ? ms[Math.ceil(ms.length * q) - 1] : "N/A");
  return { p50: at(0.5), p90: at(0.9) };
}

/** One verifier outcome per unique trial key. Both timestamps are Unix milliseconds. */
export interface TaskOutcome {
  task: string;
  start: number;
  end: number;
  passed: boolean;
  toolCalls: number;
}

/** Validate the price snapshot before starting paid trials. Missing model rates are handled per request. */
export function readPricing(file: string): Pricing {
  const pricing: Pricing = JSON.parse(fs.readFileSync(file, "utf8"));
  if (
    !name(pricing?.version) ||
    !name(pricing.date) ||
    !Number.isFinite(Date.parse(pricing.date)) ||
    new Date(pricing.date).toISOString().slice(0, 10) !== pricing.date ||
    pricing.unit !== "USD/MTok" ||
    !pricing.models ||
    typeof pricing.models !== "object" ||
    Array.isArray(pricing.models)
  )
    throw new Error("Invalid pricing.json");
  return pricing;
}

/** Read log.jsonl and pricing.json, then write results.json. Incomplete costs propagate to the entire group. */
export function writeAccounting(dir: string, outcomes: readonly TaskOutcome[]) {
  const pricing = readPricing(path.join(dir, "pricing.json"));
  const groups = new Map<string, Packet[]>();
  for (const t of outcomes) {
    if (
      !name(t?.task) ||
      groups.has(t.task) ||
      !count(t.start) ||
      !count(t.end) ||
      t.end < t.start ||
      !count(t.toolCalls) ||
      typeof t.passed !== "boolean"
    )
      throw new Error("Invalid or duplicate task outcome");
    groups.set(t.task, []);
  }
  for (const p of packets(dir)) {
    const calls = groups.get(p.task);
    if (!calls) throw new Error("Packet without a task outcome");
    calls.push(p);
  }
  const ttft: number[] = [];
  const tokens = { uncached_input: 0, cache_read: 0, cache_write: 0, output: 0 };
  let complete = true;
  let total = 0;
  const tasks = outcomes.map(({ task, start, end, passed, toolCalls }) => {
    const calls = groups.get(task)!;
    let known = calls.length > 0;
    if (!known) complete = false;
    let cost = 0;
    for (const p of calls) {
      if (p.start < start || p.end > end) throw new Error("Packet outside task time range");
      if (p.ttft !== null) ttft.push(p.ttft - p.start);
      const m = measure(p, pricing.models[p.model]);
      if (!m) complete = false;
      else for (const key of Object.keys(tokens) as (keyof typeof tokens)[]) tokens[key] += m.tokens[key];
      if (m?.microUsd === undefined) known = false;
      else cost += m.microUsd;
    }
    total += cost;
    return { task, start, end, passed, toolCalls, usd: known ? cost / 1e6 : "unknown" } as const;
  });
  const totalUsd = tasks.every((t) => typeof t.usd === "number") ? total / 1e6 : "unknown";
  const passed = tasks.filter((t) => t.passed).length;
  const input = tokens.uncached_input + tokens.cache_read + tokens.cache_write;
  const results = {
    version: pricing.version,
    date: pricing.date,
    tasks,
    passed,
    trials: tasks.length,
    totalUsd,
    meanUsd: totalUsd === "unknown" ? "unknown" : tasks.length ? totalUsd / tasks.length : "N/A",
    passesPer100Usd: totalUsd === "unknown" ? "unknown" : totalUsd ? (100 * passed) / totalUsd : "N/A",
    tokens: complete ? tokens : "unknown",
    cacheHitRate: !complete ? "unknown" : input ? tokens.cache_read / input : "N/A",
    ttftMs: percentiles(ttft),
    endToEndMs: percentiles(tasks.map((t) => t.end - t.start)),
    toolCalls: tasks.reduce((sum, t) => sum + t.toolCalls, 0),
  } as const;
  writeJson(path.join(dir, "results.json"), results);
  return results;
}
