// What a swarm keeps of its workers on disk (session/swarm-files.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { swarmTable } from "../dist/modes/swarm-table.js";
import { Swarm } from "../dist/session/swarm.js";
import { label, WorkerFiles } from "../dist/session/swarm-files.js";
import { tmp } from "./cli-harness.mjs";

const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };

test("workers are read in the order they were started, the others after them and only when they are the conversation's", () => {
  const files = new WorkerFiles(tmp());
  // b has had the last task.
  for (const [name, began] of Object.entries({ a: 1, b: 9, c: 5, other: 2 })) {
    files.save({ name, role: "general", state: "done", began, ended: 10, tasks: 1, turns: 1, usage });
    fs.writeFileSync(files.file(name, "jsonl"), '{"type":"user","content":"go"}\n');
  }
  const names = (started, others) => files.load({ started, others }).map((w) => w.name);
  assert.deepEqual(names(["b", "c", "../a", "gone", "a"], false), ["b", "c", "a"]);
  assert.deepEqual(names(["c"], true), ["c", "a", "other", "b"]);
});

test("a title and a role are a few words on one line, however they were saved", () => {
  assert.equal(label("  Fix\n the \x1b[31mparser\u202e "), "Fix the ^[[31mparser\\u202e");
  assert.equal(label("\u{1f41d}".repeat(100)), "\u{1f41d}".repeat(80));

  const files = new WorkerFiles(tmp());
  const long = `a\x1b]0;x\x07\n${"b".repeat(200)}`;
  const kept = { name: "a", role: long, title: long, state: "done", tasks: 1, turns: 1, usage };
  fs.writeFileSync(files.file("a", "json"), JSON.stringify(kept));
  fs.writeFileSync(files.file("a", "jsonl"), "");
  const past = { started: ["a"], others: false };
  const [a] = files.load(past);
  assert.deepEqual([a.title, a.role], [label(long), label(long)]);
  assert.equal(a.title.length, 80);
  fs.writeFileSync(files.file("a", "json"), JSON.stringify({ ...kept, title: { a: 1 } }));
  assert.equal(files.load(past)[0].title, undefined);
  assert.match(swarmTable([{ ...a, role: "x\x1b[2J" }])[1], /^a +x\^\[\[2J +done/);
});

/** Start the worker `a` of a swarm in `dir`. Its process is never to run. */
function startIn(dir) {
  const role = { name: "general", description: "", prompt: "Be brief.", source: "user" };
  const launch = () => assert.fail("it was started");
  const ctx = { agent: "agent", signal: new AbortController().signal, emit: () => {}, attach: () => () => {} };
  new Swarm({ dir, offered: () => [role], roles: () => [role], launch, gate: () => "ask" }).start("a", "go", undefined, ctx);
}

test("a worker does not start in a folder that is a link", () => {
  const [at, target] = [tmp(), tmp()];
  const dir = path.join(at, "run.jsonl.swarm");
  fs.symlinkSync(target, dir, "junction"); // Windows lets every user make one
  assert.throws(() => startIn(dir), /run\.jsonl\.swarm is a link/);
  new WorkerFiles(dir).save({ name: "a", role: "general", state: "done", began: 1, tasks: 1, turns: 1, usage });
  assert.deepEqual(fs.readdirSync(target), []);
});

test("a worker does not start when a file of it is a link, also one to nothing", (t) => {
  for (const ext of ["jsonl", "json", "prompt.md"]) {
    const [dir, target] = [tmp(), path.join(tmp(), "target")];
    try {
      fs.symlinkSync(target, path.join(dir, `w-a.${ext}`));
    } catch (err) {
      if (err.code !== "EPERM") throw err;
      return t.skip("this user may not make links");
    }
    assert.throws(() => startIn(dir), /is a link/, ext);
    assert.ok(!fs.existsSync(target), ext);
    if (ext === "jsonl") continue; // with a target the name is taken
    fs.writeFileSync(target, "kept");
    assert.throws(() => startIn(dir), /is a link/, ext);
    new WorkerFiles(dir).save({ name: "a", role: "general", state: "done", began: 1, tasks: 1, turns: 1, usage });
    assert.equal(fs.readFileSync(target, "utf8"), "kept", ext);
  }
});

test("a worker is copied neither from a folder that is a link nor to one", () => {
  const [at, target] = [tmp(), tmp()];
  const [own, linked] = [new WorkerFiles(path.join(at, "own")), new WorkerFiles(path.join(at, "linked"))];
  fs.symlinkSync(target, path.join(at, "linked"), "junction");
  own.make();
  fs.writeFileSync(own.file("a", "jsonl"), "a");
  fs.writeFileSync(path.join(target, "w-b.jsonl"), "b");
  assert.throws(() => linked.copy(own, "a"), /linked is a link/);
  assert.throws(() => own.copy(linked, "b"), /linked is a link/);
  assert.deepEqual([fs.readdirSync(target), own.has("b")], [["w-b.jsonl"], false]);
});

test("a worker's files are replaced as a whole: another name of the old one keeps what it had", () => {
  const [dir, other] = [tmp(), tmp()];
  const files = new WorkerFiles(dir);
  for (const ext of ["json", "prompt.md"]) {
    fs.writeFileSync(path.join(other, ext), "old");
    fs.linkSync(path.join(other, ext), files.file("a", ext));
  }
  files.save({ name: "a", role: "general", state: "done", began: 1, tasks: 1, turns: 1, usage });
  files.writePrompt("a", "Be brief.");
  assert.equal(JSON.parse(fs.readFileSync(files.file("a", "json"), "utf8")).name, "a");
  assert.equal(fs.readFileSync(files.file("a", "prompt.md"), "utf8"), "Be brief.");
  for (const ext of ["json", "prompt.md"]) assert.equal(fs.readFileSync(path.join(other, ext), "utf8"), "old");
});
