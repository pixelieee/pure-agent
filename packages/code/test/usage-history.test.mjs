// What the saved conversations used (session/usage-history.ts), and the `usage` request of `pure --rpc`.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
/** Opening the files that `which` picks gives one that never answers a read. `onRead` is called when it is read. */
function silent(t, which, onRead) {
  const { open } = fs.promises;
  const handle = {
    stat: async () => ({ isFile: () => true, size: 100 }),
    read: () => {
      onRead();
      return new Promise(() => {});
    },
    close: async () => {},
  };
  t.mock.method(fs.promises, "open", (file, ...rest) => (which(path.basename(file)) ? Promise.resolve(handle) : open(file, ...rest)));
}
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

  test("a conversation with more bytes than are left is left out, and those after it are read", async () => {
    const home = tmp();
    const small = fs.statSync(save(home, "/work", "new", [turn(0, 10, 1)])).size;
    save(home, "/work", "large", [turn(1, 20, 2), { type: "tool_result", id: "t", name: "shell", output: "x".repeat(5_000), isError: false }], {
      created: 1,
      updated: 1,
    });
    const older = fs.statSync(save(home, "/work", "older", [turn(2, 5, 5)], { created: 2, updated: 2 })).size;
    const { tasks, cut } = await history(home, 7, { bytes: small + older, ms: 60_000 });
    assert.deepEqual([tasks.map((t) => t.id), cut], [["new", "older"], 1]);
  });

  test("a log that can't be read, or has a line of more than 8 MiB, is left out", async () => {
    const home = tmp();
    save(home, "/work", "new", [turn(0, 10, 1)]);
    save(home, "/work", "older", [turn(1, 20, 2)], { created: 1, updated: 1 });
    const file = save(home, "/work", "broken", []);
    fs.rmSync(file);
    fs.mkdirSync(file);
    fs.appendFileSync(path.join(path.dirname(file), "new.jsonl"), '{"type":"model_response","mess');
    const long = turn(0, 1, 1);
    long.message.content[0].text = "x".repeat(8 * 1024 * 1024);
    save(home, "/work", "long", [long]);
    const all = await history(home);
    assert.deepEqual([all.tasks.map((t) => t.id), all.cut], [["older", "new"], 2]);
  });

  test("the files are looked for without holding up others, and within the limit of time", async (t) => {
    const home = tmp();
    save(home, "/work", "a", [turn(0, 10, 1)]);
    for (const name of ["readdirSync", "readFileSync", "statSync", "openSync"])
      t.mock.method(fs, name, () => {
        throw new Error(`${name}() holds up everything else`);
      });
    assert.deepEqual((await history(home)).days, [row(0, 10, 1, 1)]);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (const name of ["readdir", "stat"]) {
      const stuck = t.mock.method(fs.promises, name, () => {
        t.mock.timers.tick(5_000);
        return new Promise(() => {});
      });
      assert.deepEqual(await history(home), { days: [], tasks: [], more: false, cut: 1 }, name);
      stuck.mock.restore();
    }
  });

  test("a log that never gives a byte is left at the end of the time, or when nobody waits any more; the others count", async (t) => {
    const home = tmp();
    // They are read eight at a time, the latest first.
    for (let i = 0; i < 8; i++) save(home, "/work", `t${i}`, [turn(0, 10, 1)]);
    save(home, "/work", "silent", [turn(1, 5, 5)], { created: 1, updated: 1 });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let stop = () => t.mock.timers.tick(5_000);
    silent(
      t,
      (name) => name === "silent.jsonl",
      () => stop(),
    );
    const late = await history(home);
    assert.deepEqual([late.days, late.cut], [[row(0, 80, 8, 8)], 1]);
    const gone = new AbortController();
    stop = () => gone.abort();
    assert.equal((await usageHistory(home, 7, gone.signal)).cut, 1);
  });

  test("a pipe in the place of a log or a sidecar is not waited for", { skip: process.platform === "win32" }, async () => {
    const home = tmp();
    save(home, "/work", "a", [turn(0, 10, 1)]);
    const log = save(home, "/work", "log", []);
    const sidecar = save(home, "/work", "sidecar", []).replace(/jsonl$/, "meta.json");
    save(home, "/work", "worker", [], { workers: { w: [] } });
    for (const file of [log, sidecar, path.join(path.dirname(log), "worker.swarm", "w-w.jsonl")]) {
      fs.rmSync(file);
      execFileSync("mkfifo", [file]);
    }
    const { days, cut } = await history(home, 7, { bytes: 1e9, ms: 2 ** 31 - 1 });
    assert.deepEqual([days, cut], [[row(0, 10, 1, 1)], 3]);
  });

  test("a damaged entry is left out, and spoils none of the others", async () => {
    const home = tmp();
    const withUsage = (usage) => ({ ...turn(0, 0, 0), message: { ...turn(0, 0, 0).message, usage } });
    const child = (usage, path = "agent/look#1") => ({ path, usage, stopReason: "end_turn", provider: "relay", model: "m1", time: noon(0) });
    save(home, "/work", "bad", [
      ...[undefined, {}, { input_tokens: 5 }, { input_tokens: -1, output_tokens: 1 }, { input_tokens: 1.5, output_tokens: 1 }].map(withUsage),
      withUsage({ input_tokens: "5", output_tokens: 1 }),
      withUsage({ input_tokens: 2 ** 53, output_tokens: 1 }),
      { type: "compaction", ok: false, usage: {} },
      { type: "done", children: [null, child({}), child(undefined), child(used(1, 1), 7), child(used(3, 3))] },
      { type: "done", children: "none" },
      { ...turn(0, 100, 10), time: 1e300 },
      { ...turn(0, 100, 10), time: noon(-2) },
      { ...turn(0, 100, 10), provider: 7 },
    ]);
    save(home, "/work", "good", [turn(0, 10, 1)]);
    const { provider: _, ...unnamed } = row(0, 100, 10, 1);
    // The two with a wrong time count for the day of their conversation.
    assert.deepEqual((await history(home)).days, [row(0, 213, 24, 3), unnamed]);
  });

  test("what has no time is not said to be of a conversation that began before", async () => {
    const home = tmp();
    save(home, "/work", "old", [turn(undefined, 1_000_000, 0), turn(0, 5, 0)], { created: 3 });
    const { days, tasks } = await history(home, 1);
    assert.deepEqual(
      tasks.map((t) => [t.id, t.input]),
      [["old", 5]],
    );
    assert.deepEqual(
      days.map((d) => [d.day, d.input]),
      [
        [day(0), 5],
        [undefined, 1_000_000],
      ],
    );
    assert.equal((await history(home, 4)).tasks[0].input, 1_000_005);
  });

  test("the title and the directory of a conversation are texts of a limited length, and so is the list of days", async () => {
    const home = tmp();
    const change = (id, more) => {
      const file = path.join(projectDir(home, "/work"), `${id}.meta.json`);
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), ...more }));
    };
    save(home, "/work", "odd", [turn(0, 2, 0)]);
    change("odd", { title: { a: 1 }, cwd: 7 });
    save(home, "/work", "long", [turn(0, 1, 0, { provider: "p".repeat(300) })]);
    change("long", { title: `a\n${"b".repeat(300)}`, cwd: "/".repeat(5_000) });
    save(home, "/work", "other", [turn(0, 9, 0)]);
    change("other", { id: "another" });
    const few = await history(home);
    assert.deepEqual(
      few.tasks.map((t) => [t.title, t.cwd]),
      [
        ["", ""],
        [`a ${"b".repeat(198)}`, "/".repeat(4_096)],
      ],
    );
    assert.deepEqual([few.days[1].provider, few.cut], ["p".repeat(200), 1]);
    const many = tmp();
    save(
      many,
      "/work",
      "a",
      Array.from({ length: 5_003 }, (_, i) => turn(0, 1, 0, { model: `m${i}` })),
    );
    const { days } = await history(many);
    assert.equal(days.length, 5_001);
    assert.deepEqual(days[0], { day: day(0), input: 3, output: 0, cacheRead: 0, cacheWrite: 0, turns: 3 });
  });

  test("the first day is a whole one, also where the clocks change at midnight", async (t) => {
    // By its name: without the variable, this process would stay where it was sent.
    const here = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
    t.after(() => (process.env.TZ = here));
    process.env.TZ = "America/Havana"; // 8 March 2026 begins at 1:00
    t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 2, 8, 15) });
    const home = tmp();
    save(home, "/work", "a", [{ ...turn(0, 10, 1), time: new Date(2026, 2, 7, 0, 30).getTime() }], { created: 1 });
    assert.deepEqual((await history(home, 2)).days, [row(1, 10, 1, 1)]);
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
    const found = [];
    for await (const line of linesThatStart(file, ['{"a"'], never)) found.push(line);
    assert.deepEqual(found, wanted);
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
