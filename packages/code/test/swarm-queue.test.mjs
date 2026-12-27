// The order of a swarm's workers: one that builds on others waits for them, one past the limit waits for room, and one whose
// ground is gone does not begin. The workers are real processes; what they say is scripted.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { WorkerFiles } from "../dist/session/swarm-files.js";
import { Swarm } from "../dist/session/swarm.js";
import { tmp } from "./cli-harness.mjs";

const GENERAL = { name: "general", description: "", source: "builtin" };
const never = new AbortController().signal;

/** A worker that ends its task when it is told: "end", "fail" or "limit". It says what its task was. */
const CHILD = `const say = (event) => console.log(JSON.stringify({ seq: 0, agent: "agent", time: 0, event }));
  const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let task;
  require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
    const m = JSON.parse(l);
    if (m.type === "prompt") return say({ type: "user", content: (task = m.content) });
    if (m.type !== "steer") return;
    say({ type: "user", content: m.content, steer: true });
    if (m.content === "fail") process.exit(1);
    say({ type: "done", stopReason: m.content === "limit" ? "max_turns" : "end_turn", turns: 1, result: "did [" + task + "]", usage });
  });`;

function setup(t, opts = {}) {
  const events = [];
  const lead = new AbortController();
  const ctx = { agent: "agent", signal: lead.signal, emit: (e) => events.push(e.event), attach: () => () => {} };
  const launch = () => ({ command: process.execPath, args: ["-e", CHILD], env: process.env });
  const dir = path.join(tmp(), "swarm");
  const swarm = new Swarm({ dir, offered: () => [GENERAL], roles: () => [GENERAL], launch, gate: () => false, ...opts });
  t.after(() => swarm.close());
  const start = (name, after) => swarm.start(name, `task of ${name}`, undefined, ctx, undefined, after);
  const tell = (name, message) => swarm.send(name, message, ctx);
  const states = () => Object.fromEntries(swarm.list().map((w) => [w.name, w.state]));
  /** What the lead is woken with. */
  const report = async () => (assert.equal(await swarm.wait(never), true), swarm.take().content);
  /** Settles once `name` is no longer in the state it is in now. */
  const moves = async (name) => {
    for (const was = states()[name]; states()[name] === was; ) await new Promise((r) => setImmediate(r));
  };
  return { swarm, dir, lead, events, start, tell, states, moves, report };
}

test("a worker starts by itself when those it builds on are done, with what they said last; the lead is woken once", async (t) => {
  const { swarm, events, start, tell, states, moves, report } = setup(t);
  start("store");
  start("cli");
  assert.match(start("docs", ["store", "CLI"]), /^docs \(general\) waits for store, cli and then starts by itself/);
  assert.deepEqual(events.at(-1), { type: "subagent_queued", path: "agent/docs", depth: 1, role: "general", after: ["store", "cli"] });
  assert.deepEqual(swarm.list()[2].after, ["store", "cli"]);
  assert.equal(tell("docs", "Mention the flag."), "Sent. docs has not begun yet, and gets it with its task.");
  tell("store", "end");
  await moves("store");
  assert.equal(states().docs, "queued", "one of two is not enough");
  tell("cli", "end");
  await moves("docs");
  assert.deepEqual(states(), { store: "done", cli: "done", docs: "working" });
  const begun = events.findLast((e) => e.type === "subagent_start");
  assert.deepEqual([begun.path, begun.after, swarm.list()[2].after], ["agent/docs", ["store", "cli"], ["store", "cli"]]);
  tell("docs", "end");
  const got = await report();
  assert.equal(got.match(/^Worker \w+ finished/gm).join(), "Worker store finished,Worker cli finished,Worker docs finished", "all in one notice");
  const task = swarm.take() ?? got.slice(got.indexOf("Worker docs"));
  assert.match(
    task,
    /builds on the work of 2 other workers[\s\S]*did \[task of store\][\s\S]*did \[task of cli\][\s\S]*Your task:\n.*task of docs[\s\S]*Mention the flag\./,
  );
  assert.equal(await swarm.wait(never), false);
});

test("a start past the limit waits for room, first come first served", async (t) => {
  const { swarm, start, tell, states, moves, report } = setup(t, { workers: 1 });
  start("a");
  assert.match(start("b"), /^b \(general\) starts by itself as soon as there is room/);
  start("c", ["b"]);
  start("d");
  assert.deepEqual(states(), { a: "working", b: "queued", c: "queued", d: "queued" });
  assert.equal(swarm.active, true);
  tell("a", "end");
  await report();
  assert.deepEqual(states(), { a: "done", b: "working", c: "queued", d: "queued" });
  tell("b", "end");
  await moves("b"); // c gets its report, so the lead is not woken for it
  assert.deepEqual(states(), { a: "done", b: "done", c: "working", d: "queued" });
});

for (const [how, said] of [
  ["fail", "failed"],
  ["limit", "stopped before it finished"],
]) {
  test(`when one before it comes to nothing (${how}), a worker and those behind it do not begin, and the lead is told`, async (t) => {
    const { swarm, events, start, tell, states, report } = setup(t);
    start("store");
    start("docs", ["store"]);
    start("check", ["docs"]);
    tell("store", how);
    const got = await report();
    assert.ok(got.includes(`Worker docs was not started: store, which it builds on, ${said}.`), got);
    assert.match(got, /Worker check was not started: docs, which it builds on, was stopped\./);
    assert.deepEqual([states().docs, states().check, swarm.active], ["stopped", "stopped", false]);
    assert.equal(events.filter((e) => e.type === "subagent_end").length, 3);
    assert.throws(() => start("more", ["docs"]), /more can't wait for that: docs, which it builds on, was stopped/);
    // It knows its task still.
    assert.match(tell("docs", "Do it without the store."), /^Started docs on its task, with your message/);
    tell("docs", "end");
    assert.match(await report(), /did \[task of docs\n\nDo it without the store\.\]/);
  });
}

test("stopping one that waits takes away those behind it, also when they stand before it in the queue", async (t) => {
  const { swarm, start, tell, states, report } = setup(t, { workers: 1 });
  start("a");
  tell("a", "end");
  await report();
  start("b");
  tell("a", "again"); // a goes on when there is room, behind c
  assert.equal(states().a, "queued");
  start("c", ["a"]);
  assert.equal(await swarm.stopWorker("a", true), "Stopped a before it began.");
  assert.deepEqual(states(), { a: "stopped", b: "working", c: "stopped" });
  assert.match(await report(), /Worker a was not started: the user stopped it\.[\s\S]*Worker c was not started: a, which/);
});

test("when the lead's task ends, none of those that wait begins, and none is left waiting", async (t) => {
  const { swarm, dir, lead, start, states } = setup(t, { workers: 1 });
  start("a");
  start("b", ["a"]);
  lead.abort();
  await swarm.stop();
  assert.deepEqual([states(), swarm.active], [{ a: "stopped", b: "stopped" }, false]);
  assert.match(swarm.take().content, /Worker b was not started: the task that it is a part of ended before its turn came/);
  assert.ok(!fs.existsSync(path.join(dir, "w-b.jsonl")));
});

test("a name that is not there can't be waited for, and the queue has an end", (t) => {
  const { swarm, start } = setup(t, { workers: 1 });
  assert.throws(() => start("a", ["b"]), /No worker named b/);
  assert.deepEqual(swarm.list(), []);
  start("a");
  for (let i = 0; i < 16; i++) start(`w${i}`);
  assert.throws(() => start("more"), /16 workers wait already/);
});

test("a worker of an earlier session can be built on: its last message is read from its conversation", async (t) => {
  const { dir, start, tell, report } = setup(t);
  start("store");
  tell("store", "end");
  await report();
  // The scripted worker writes no log of its own.
  const log = [
    { type: "user", content: "x" },
    { type: "done", stopReason: "end_turn", turns: 1, result: "the store is in db.ts", usage: {} },
  ];
  fs.writeFileSync(path.join(dir, "w-store.jsonl"), log.map((e) => `${JSON.stringify(e)}\n`).join(""));
  const later = setup(t, { dir, past: { started: ["store"], others: false } });
  assert.match(later.start("docs", ["store"]), /^Started docs/);
  later.tell("docs", "end");
  assert.match(await later.report(), /the store is in db\.ts[\s\S]*Your task:/);
  fs.copyFileSync(path.join(dir, "w-store.jsonl"), path.join(dir, "w-docs.jsonl"));
  const kept = new WorkerFiles(dir).load({ started: ["store", "docs"], others: false });
  assert.deepEqual(
    kept.map((w) => [w.name, w.after]),
    [
      ["store", undefined],
      ["docs", ["store"]],
    ],
  );
});
