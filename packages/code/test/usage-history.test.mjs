// What the saved conversations used (session/usage-history.ts), and the `usage` request of `pure --rpc`.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { linesThatStart } from "../dist/common/log-lines.js";
import { projectDir } from "../dist/session/store.js";
import { usageHistory } from "../dist/session/usage-history.js";
import { client, tmp } from "./cli-harness.mjs";

/** Noon, `ago` days ago, in the local time zone. */
const noon = (ago) => {
  const d = new Date();
  d.setHours(12, 0, 0, 0);
  d.setDate(d.getDate() - ago);
  return d.getTime();
};
const day = (ago) => {
  const d = new Date(noon(ago));
  return [d.getFullYear(), d.getMonth() + 1, d.getDate()].map((n) => String(n).padStart(2, "0")).join("-");
};
let ids = 0;
/** A model turn that used this many tokens; `ago` undefined: from before pure logged the time. */
const turn = (ago, input, output, { model = "m1", provider = "relay", read = 0, write = 0 } = {}) => ({
  type: "model_response",
  message: {
    id: `r${++ids}`,
    model,
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    usage: { input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: write },
  },
  ...(ago === undefined ? {} : { provider, time: noon(ago) }),
});
const used = (inputTokens, outputTokens) => ({ inputTokens, outputTokens, cacheReadTokens: 0, cacheWriteTokens: 0 });
const lines = (log) => log.map((e) => `${JSON.stringify(e)}\n`).join("");

/** Saves a conversation as pure does, last saved `updated` days ago. */
function save(home, cwd, id, log, { created = 0, updated = 0, workers = {} } = {}) {
  const dir = projectDir(home, cwd);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, lines([{ type: "user", content: `task ${id}` }, ...log]));
  fs.utimesSync(file, noon(updated) / 1000, noon(updated) / 1000);
  const meta = { id, cwd, title: `task ${id}`, model: "relay/m1", created: noon(created), updated: noon(updated), turns: 1 };
  fs.writeFileSync(path.join(dir, `${id}.meta.json`), JSON.stringify(meta));
  for (const [name, log] of Object.entries(workers)) {
    fs.mkdirSync(path.join(dir, `${id}.swarm`), { recursive: true });
    fs.writeFileSync(path.join(dir, `${id}.swarm`, `w-${name}.jsonl`), lines(log));
  }
  return file;
}
const never = new AbortController().signal;
const plain = (v) => JSON.parse(JSON.stringify(v));
const history = async (home, days = 7, limits) => plain(await usageHistory(home, days, never, limits));
const row = (ago, input, output, turns, more = {}) => ({
  day: day(ago),
  provider: "relay",
  model: "m1",
  input,
  output,
  cacheRead: 0,
  cacheWrite: 0,
  turns,
  ...more,
});

describe("what saved conversations used", () => {
  test("by day, provider and model, for all projects; before that time nothing counts", async () => {
    const home = tmp();
    save(home, "/work/one", "a", [turn(9, 1000, 1000), turn(1, 10, 1), turn(0, 20, 2, { read: 100, write: 5 }), turn(0, 1, 1, { model: "m2" })], {
      created: 9,
    });
    save(home, "/work/two", "b", [turn(0, 30, 3), turn(0, 7, 7, { provider: "other" })]);
    save(home, "/work/two", "old", [turn(8, 5, 5)], { created: 8, updated: 8 });
    const { days, tasks, more, cut } = await history(home);
    assert.deepEqual(days, [
      row(0, 155, 5, 2, { cacheRead: 100, cacheWrite: 5 }),
      row(0, 7, 7, 1, { provider: "other" }),
      row(0, 1, 1, 1, { model: "m2" }),
      row(1, 10, 1, 1),
    ]);
    assert.deepEqual(tasks, [
      { id: "a", cwd: "/work/one", title: "task a", input: 136, output: 4, cacheRead: 100, cacheWrite: 5 },
      { id: "b", cwd: "/work/two", title: "task b", input: 37, output: 10, cacheRead: 0, cacheWrite: 0 },
    ]);
    assert.deepEqual([more, cut], [false, 0]);
    assert.deepEqual(await history(tmp()), { days: [], tasks: [], more: false, cut: 0 });
  });

  test("workers, sub-agents and summaries count with their conversation, each once", async () => {
    const home = tmp();
    const from = { provider: "relay", model: "m1", time: noon(0) };
    const children = [
      { path: "agent/research#1", usage: used(5, 5), stopReason: "end_turn", ...from, model: "small" },
      { path: "agent/parser", usage: used(40, 4), stopReason: "end_turn" }, // a worker: it has its own log
    ];
    const log = [
      turn(0, 10, 1),
      {
        type: "compaction",
        trigger: "auto",
        ok: true,
        firstKept: 0,
        content: [],
        skills: "",
        tokensBefore: 9,
        tokensAfter: 1,
        usage: used(3, 3),
        ...from,
      },
      { type: "done", result: "", stopReason: "end_turn", turns: 1, usage: used(58, 13), children },
    ];
    save(home, "/work", "a", log, { workers: { parser: [turn(0, 40, 4)] } });
    const { days, tasks } = await history(home);
    assert.deepEqual(days, [row(0, 53, 8, 2), row(0, 5, 5, 0, { model: "small" })]);
    assert.deepEqual([tasks[0].input, tasks[0].output], [58, 13]);
  });

  test("a turn without a time counts for the day of its conversation, or without a day", async () => {
    const home = tmp();
    save(home, "/work", "a", [turn(undefined, 10, 1)], { created: 2, updated: 2 });
    save(home, "/work", "b", [turn(undefined, 20, 2), turn(0, 5, 5)], { created: 3 });
    assert.deepEqual((await history(home)).days, [
      row(0, 5, 5, 1),
      { day: day(2), model: "m1", input: 10, output: 1, cacheRead: 0, cacheWrite: 0, turns: 1 },
      { model: "m1", input: 20, output: 2, cacheRead: 0, cacheWrite: 0, turns: 1 },
    ]);
  });

  test("what a conversation took over from another counts once", async () => {
    const home = tmp();
    const both = [turn(1, 10, 1), turn(0, 10, 1)];
    save(home, "/work", "a", both, { created: 1 });
    save(home, "/work", "b", [...both, turn(0, 5, 5)], { created: 1 });
    assert.deepEqual((await history(home)).days, [row(0, 15, 6, 2), row(1, 10, 1, 1)]);
  });

  test("past the limits, and for a log that can't be read: how many conversations are left out", async () => {
    const home = tmp();
    save(home, "/work", "new", [turn(0, 10, 1)]);
    const { size } = fs.statSync(save(home, "/work", "older", [turn(1, 20, 2)], { created: 1, updated: 1 }));
    const first = await history(home, 7, { bytes: size + 1, ms: 60_000 });
    assert.deepEqual([first.tasks.map((t) => t.id), first.cut], [["new"], 1]);
    assert.equal((await history(home, 7, { bytes: 1e9, ms: 0 })).cut, 2);
    const file = save(home, "/work", "broken", []);
    fs.rmSync(file);
    fs.mkdirSync(file);
    fs.appendFileSync(path.join(path.dirname(file), "new.jsonl"), '{"type":"model_response","mess');
    const all = await history(home);
    assert.deepEqual([all.tasks.map((t) => t.id), all.cut], [["older", "new"], 1]);
  });

  test("the 20 that used most", async () => {
    const home = tmp();
    for (let i = 1; i <= 21; i++) save(home, "/work", `t${i}`, [turn(0, i, 0)]);
    const { tasks, more } = await history(home);
    assert.deepEqual([tasks.length, tasks[0].id, tasks.at(-1).id, more], [20, "t21", "t2", true]);
  });

  test("lines of a large file, wherever its parts are cut", async () => {
    const file = path.join(tmp(), "log");
    const part = 256 * 1024;
    // The second line begins three characters before the end of the first part; the third is longer than a part.
    const wanted = [`{"a":${"1".repeat(10)}}`, `{"a":"${"é".repeat(part)}"}`, '{"a":3}'];
    const text = `{"b":"${"x".repeat(part - 3 - 9)}"}\n${wanted[0]}\n{"b":2}\n\n${wanted[1]}\n{"b":"${"y".repeat(part * 2)}"}\n${wanted[2]}`;
    fs.writeFileSync(file, text);
    let bytes = 0;
    const found = [];
    for await (const line of linesThatStart(file, ['{"a"'], (n) => (bytes += n))) found.push(line);
    assert.deepEqual(found, wanted);
    assert.equal(bytes, Buffer.byteLength(text));
  });

  test("--rpc: usage", async () => {
    const home = tmp();
    save(home, "/work", "a", [turn(0, 10, 1), turn(5, 7, 7)], { created: 5 });
    const c = await client(["-C", tmp()], { PURE_HOME: home });
    const { type, days, tasks, more, cut } = await c.ask({ type: "usage", days: 1 });
    assert.deepEqual({ type, days, more, cut }, { type: "usage", days: [row(0, 10, 1, 1)], more: false, cut: 0 });
    assert.deepEqual(tasks, [{ id: "a", cwd: "/work", title: "task a", input: 10, output: 1, cacheRead: 0, cacheWrite: 0 }]);
    assert.equal((await c.ask({ type: "usage" })).days.length, 2);
    for (const days of [0, 1.5, 367, "7"]) assert.match((await c.ask({ type: "usage", days })).message, /whole number from 1 to 366/);
    await c.close();
  });
});
