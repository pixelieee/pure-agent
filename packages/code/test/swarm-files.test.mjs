// What a swarm keeps of its workers on disk (session/swarm-files.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { swarmTable } from "../dist/modes/swarm-table.js";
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
