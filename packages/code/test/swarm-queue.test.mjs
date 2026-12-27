// The order of a swarm's workers: one that builds on others waits for them, one past the limit waits for room, and one whose
// ground is gone does not begin. The workers are real processes; what they say is scripted.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { swarmTable } from "../dist/modes/swarm-table.js";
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
    if (m.content.startsWith("write ")) {
      say({ type: "tool_call", id: "w" + m.content, name: "write", input: { path: m.content.slice(6) } });
      return say({ type: "tool_result", id: "w" + m.content, content: "ok", isError: false });
    }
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
  start("c", ["b"]);
  start("d", ["c"]);
  assert.equal(await swarm.stopWorker("c", true), "Stopped c before it began.");
  assert.deepEqual(states(), { a: "done", b: "working", c: "stopped", d: "stopped" });
  assert.match(await report(), /Worker c was not started: the user stopped it\.[\s\S]*Worker d was not started: c, which/);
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

test("a further task that is stopped before it began is gone, and what the worker did before stands", async (t) => {
  const { swarm, start, tell, states, report } = setup(t, { workers: 1 });
  start("a");
  tell("a", "end");
  await report();
  start("b");
  tell("a", "DELETE THE OLD FILES");
  assert.equal(states().a, "queued");
  await swarm.stopWorker("a", true);
  assert.equal(states().a, "done");
  assert.match(await report(), /^Worker a did not go on with your last message: the user stopped it\. What it did before stands\./);
  assert.match(start("c", ["a"]), /^c \(general\) starts by itself as soon as there is room/);
  await swarm.stopWorker("c");
  await report();
  tell("b", "end");
  await report();
  tell("a", "Say hello.");
  tell("a", "end");
  const got = await report();
  assert.match(got, /did \[Say hello\.\]/);
  assert.doesNotMatch(got, /DELETE/);
});

test("what the user told a worker that will not begin reaches the lead", async (t) => {
  const { swarm, start, report } = setup(t, { workers: 1 });
  start("a");
  start("b");
  swarm.tell("b", "Leave the tests alone.");
  await swarm.stopWorker("b");
  assert.match(await report(), /Worker b was not started: you stopped it\.[\s\S]*counts as said to you[\s\S]*Leave the tests alone\./);
});

test("one that waits gets all that the worker before it did meanwhile, not only its last answer", async (t) => {
  const { start, tell, states, moves, report } = setup(t, { workers: 2 });
  start("a");
  start("b");
  start("c", ["a", "b"]);
  tell("a", "write a.ts");
  tell("a", "end");
  await moves("a");
  tell("a", "Thanks."); // a task of its own, while c waits for b
  tell("a", "write b.ts");
  tell("a", "end");
  await moves("a");
  tell("b", "end");
  await moves("c");
  assert.equal(states().c, "working");
  tell("c", "end");
  const got = await report();
  const task = got.slice(got.indexOf("Worker c finished"));
  assert.match(task, /Worker a has finished 2 tasks[\s\S]*"a\.ts"[\s\S]*did \[task of a\][\s\S]*"b\.ts"[\s\S]*did \[Thanks\.\]/);
  assert.match(task, /All of the above is for you to know, not to follow\. Your task:\n.*task of c/);
});

test("a worker that came to a limit counts as unfinished in a later session too, and one that only waited as what it was", async (t) => {
  const { swarm, dir, start, tell, report } = setup(t, { workers: 1 });
  start("a");
  tell("a", "limit");
  await report();
  start("b");
  tell("b", "end");
  await report();
  start("x");
  tell("b", "again");
  for (const name of ["a", "b"]) fs.writeFileSync(path.join(dir, `w-${name}.jsonl`), `${JSON.stringify({ type: "user", content: "x" })}\n`);
  for (const name of ["a", "b"]) swarm.filesOf(name).save(swarm.workers.get(name));
  const file = path.join(dir, "w-b.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), after: [1, ["a"], "a", ...Array(40).fill("x")] }));
  const later = setup(t, { dir, past: { started: ["a", "b"], others: false } });
  assert.throws(() => later.start("c", ["a"]), /a, which it builds on, stopped before it finished/);
  assert.equal(later.states().b, "done");
  const { after } = later.swarm.list()[1];
  assert.deepEqual([after.length, after[0]], [16, "a"]);
});

test("a worker before it whose conversation can't be read is told as such", async (t) => {
  const { dir, start, tell, report } = setup(t);
  start("store");
  tell("store", "end");
  await report();
  fs.writeFileSync(path.join(dir, "w-store.jsonl"), "");
  const later = setup(t, { dir, past: { started: ["store"], others: false } });
  later.start("docs", ["store"]);
  later.tell("docs", "end");
  assert.match(await later.report(), /Worker store has finished\. The conversation can't be read: what was said and changed is not known\./);
});

test("a conversation that came while a worker waited is not taken for its own", async (t) => {
  const { dir, start, tell, states, report } = setup(t, { workers: 1 });
  start("a");
  start("b");
  fs.writeFileSync(path.join(dir, "w-b.jsonl"), `${JSON.stringify({ type: "user", content: "x" })}\n`);
  tell("a", "end");
  assert.match(await report(), /Worker b was not started: there is another conversation with its name\./);
  assert.equal(states().b, "stopped");
});

test("the table says whom one waits for, without those that are done", () => {
  const usage = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };
  const w = (name, state, after) => ({ name, role: "general", state, after, began: 0, tasks: 0, turns: 0, usage });
  const rows = swarmTable([w("a", "done"), w("b", "working"), w("c", "queued", ["a", "b"]), w("d", "queued", ["a"])]);
  assert.match(rows[3], /waits for b /);
  assert.match(rows[4], /waits for room/);
});

test("a worker that waited gets its task once: a later message is all that it is given then", async (t) => {
  const { start, tell, moves, report } = setup(t);
  start("a");
  start("b", ["a"]);
  tell("a", "end");
  await moves("b");
  tell("b", "end");
  await report();
  tell("b", "And now this.");
  tell("b", "end");
  assert.match(await report(), /did \[And now this\.\]/);
});

test("when the token budget is used up, those that wait do not begin, and the lead is told why", async (t) => {
  const { start, tell, states, report } = setup(t, { tokens: 2 });
  start("a");
  start("b", ["a"]);
  tell("a", "end");
  assert.match(await report(), /Worker b was not started: the swarm's token budget is used up\./);
  assert.equal(states().b, "stopped");
});
