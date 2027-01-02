// Fixed model packets, verifier outcomes and synthetic USD rates.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { recordRequests, writeAccounting } from "@pure-agent/bench";

const rates = { uncached_input: 2, cache_read: 1, cache_write: 3, cache_write_5m: 3, cache_write_1h: 5, output: 10 };
const pricing = { version: "v1", date: "2026-12-01", unit: "USD/MTok", models: { "m-1": rates } };
const usage = { input_tokens: 100, cache_read_input_tokens: 40, cache_creation_input_tokens: 10, output_tokens: 5 };
const root = { task: "a", turn: 1, call_id: "r", parent_call_id: null, model: "m-1", start: 10, ttft: 20, end: 50, status: "ok", usage };
const tasks = [
  { task: "a", start: 0, end: 200, passed: true, toolCalls: 2 },
  { task: "b", start: 5, end: 405, passed: false, toolCalls: 1 },
];
function fixture(rows, prices = pricing) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "accounting-"));
  fs.writeFileSync(path.join(dir, "pricing.json"), JSON.stringify(prices));
  fs.writeFileSync(path.join(dir, "log.jsonl"), rows.map((r) => JSON.stringify(r)).join("\n"));
  return dir;
}

test("sum every attempt once and measure each task through verification", () => {
  const child = { ...root, parent_call_id: "r", start: 60, end: 160 };
  const cache_creation = { ephemeral_5m_input_tokens: 6, ephemeral_1h_input_tokens: 4 };
  const rows = [
    root,
    { ...child, call_id: "left", ttft: 80, input_includes_cache: "both", usage: { ...usage, cache_creation } },
    { ...child, call_id: "right", ttft: 90, status: "error" },
    { ...child, call_id: "retry", start: 100, ttft: 150 },
    { ...root, task: "b", call_id: "last", ttft: null },
  ];
  const dir = fixture([...rows, ...rows]);
  writeAccounting(dir, tasks);
  const r = JSON.parse(fs.readFileSync(path.join(dir, "results.json"), "utf8"));
  // Four calls at 320 microdollars and one at 50*2 + 40 + 6*3 + 4*5 + 5*10.
  assert.equal(r.totalUsd, 0.001508);
  assert.equal(r.meanUsd, 0.000754);
  assert.equal(r.passesPer100Usd, 100 / 0.001508);
  assert.deepEqual(r.tokens, { uncached_input: 450, cache_read: 200, cache_write: 50, output: 25 });
  assert.equal(r.cacheHitRate, 200 / 700);
  assert.deepEqual(r.ttftMs, { p50: 20, p90: 50 });
  assert.deepEqual(r.endToEndMs, { p50: 200, p90: 400 });
  assert.deepEqual([r.passed, r.trials, r.toolCalls], [1, 2, 3]);
  assert.deepEqual(
    r.tasks.map((t) => t.usd),
    [0.001188, 0.00032],
  );
  assert.deepEqual(writeAccounting(dir, tasks), r);
});

test("one missing price, packet or usage makes the group cost unknown", () => {
  for (const row of [{ ...root, model: "unknown" }, { ...root, usage: null }, { ...root, usage: { input_tokens: 1 } }, null]) {
    const r = writeAccounting(fixture([...(row ? [row] : []), { ...root, task: "b", call_id: "b" }]), tasks);
    assert.deepEqual([r.totalUsd, r.meanUsd, r.passesPer100Usd], ["unknown", "unknown", "unknown"]);
    assert.equal(r.tasks[1].usd, 0.00032);
  }
  const dir = fixture([root], { ...pricing, models: { "m-1": { ...rates, cache_read: undefined } } });
  assert.equal(writeAccounting(dir, tasks.slice(0, 1)).totalUsd, "unknown");
});

test("only nonzero cache writes need a rate (#223)", () => {
  const prices = { ...pricing, models: { "m-1": { uncached_input: 2, cache_read: 1, output: 10 } } };
  const row = { ...root, usage: { ...usage, cache_creation_input_tokens: 0 } };
  assert.equal(writeAccounting(fixture([row], prices), tasks.slice(0, 1)).totalUsd, 0.00029);
  assert.equal(writeAccounting(fixture([root], prices), tasks.slice(0, 1)).totalUsd, "unknown");
});

test("an explicit zero is free, and zero denominators have no ratio", () => {
  const zero = Object.fromEntries(Object.keys(usage).map((key) => [key, 0]));
  const r = writeAccounting(fixture([{ ...root, usage: zero, ttft: null }]), tasks.slice(0, 1));
  assert.equal(r.totalUsd, 0);
  assert.deepEqual([r.cacheHitRate, r.passesPer100Usd, r.ttftMs.p50], ["N/A", "N/A", "N/A"]);
  const empty = writeAccounting(fixture([]), []);
  assert.deepEqual([empty.meanUsd, empty.endToEndMs.p90], ["N/A", "N/A"]);
});

test("reject conflicting IDs and corrupted time or pricing metadata", () => {
  assert.throws(() => writeAccounting(fixture([root, { ...root, end: 51 }]), tasks), /call_id/);
  assert.throws(() => writeAccounting(fixture([{ ...root, ttft: 1 }]), tasks), /log.jsonl/);
  assert.throws(() => writeAccounting(fixture([{ ...root, end: 250 }]), tasks), /time range/);
  assert.throws(() => writeAccounting(fixture([root], { ...pricing, date: "2026-02-30" }), tasks), /pricing.json/);
  assert.throws(() => writeAccounting(fixture([root], { ...pricing, unit: "USD" }), tasks), /pricing.json/);
});

test("observe retries and failures without changing the stream or recording message content", async () => {
  const dir = fixture([]);
  const events = [
    { type: "retry", reason: "private" },
    { type: "call_writing", index: 0, name: "read", delta: '{"path":"a"}' },
    { type: "call_written", index: 0, name: "read", input: { path: "a" } },
    { type: "thinking", delta: "private" },
    { type: "text", delta: "private" },
  ];
  const seen = [];
  const request = { turn: 2, model: "requested" };
  const ctx = { signal: new AbortController().signal, emit: (e) => seen.push(e) };
  const response = { usage, model: "m-1" };
  const provider = {
    name: "fake",
    async sample(req, stream) {
      assert.equal(req, request);
      assert.equal(stream.signal, ctx.signal);
      for (const event of events) stream.emit(event);
      return response;
    },
  };
  const recorder = recordRequests(provider, dir, "a", "parent");
  assert.equal(await recorder.sample(request, ctx), response);
  assert.deepEqual(seen, events);
  provider.sample = async () => {
    throw new Error("private");
  };
  await assert.rejects(recorder.sample(request, ctx), /private/);
  const log = fs.readFileSync(path.join(dir, "log.jsonl"), "utf8");
  assert.doesNotMatch(log, /private/);
  const calls = log.trim().split("\n").map(JSON.parse);
  assert.deepEqual(
    calls.map((p) => p.status),
    ["retry", "ok", "error"],
  );
  assert.equal(new Set(calls.map((p) => p.call_id)).size, 3);
  assert.ok(calls.every((p) => p.turn === 2 && p.parent_call_id === "parent"));
  assert.deepEqual(calls[1].usage, usage);
  assert.equal(calls[1].model, "m-1");
  assert.ok(calls[1].ttft >= calls[1].start && calls[1].ttft <= calls[1].end);
  assert.equal(writeAccounting(dir, [{ ...tasks[0], start: calls[0].start, end: calls[2].end }]).totalUsd, "unknown");

  const toolOnlyDir = fixture([]);
  const toolOnly = recordRequests(
    {
      name: "fake",
      async sample(_req, stream) {
        stream.emit({ type: "call_writing", index: 0, name: "read", delta: '{"path":"a"}' });
        stream.emit({ type: "call_written", index: 0, name: "read", input: { path: "a" } });
        return response;
      },
    },
    toolOnlyDir,
    "a",
  );
  await toolOnly.sample(request, { signal: ctx.signal, emit: () => {} });
  const [toolOnlyCall] = fs.readFileSync(path.join(toolOnlyDir, "log.jsonl"), "utf8").trim().split("\n").map(JSON.parse);
  assert.equal(toolOnlyCall.ttft, null);
});
