// What a swarm's worker is told of its team, and what of its work reaches the lead.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ChangedFiles, timesTold, workerReport } from "../dist/session/swarm-report.js";
import { teamPrompt } from "../dist/session/swarm-team.js";
import { swarmTools } from "../dist/session/swarm-tools.js";
import { Swarm } from "../dist/session/swarm.js";
import { tmp } from "./cli-harness.mjs";

const never = new AbortController().signal;
const GENERAL = { name: "general", description: "", source: "builtin", prompt: "Be thorough." };

/** A worker whose last message has as many characters as its task says, and more. It logs that, as pure does. With "hold" it goes on until it is stopped. */
const CHILD = `const fs = require("fs");
  const say = (event) => {
    fs.appendFileSync(process.argv[1], JSON.stringify(event) + "\\n");
    console.log(JSON.stringify({ seq: 0, agent: "agent", time: 0, event }));
  };
  require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
    const m = JSON.parse(l);
    if (m.type === "interrupt") process.exit();
    if (m.type !== "prompt") return;
    say({ type: "user", content: m.content });
    if (m.content === "hold") return;
    const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
    say({ type: "done", stopReason: "end_turn", turns: 1, result: "begin " + "x".repeat(Number(m.content)) + " end", usage });
  });`;

function setup(t, was) {
  const ctx = { agent: "agent", signal: new AbortController().signal, emit: () => {}, attach: () => () => {} };
  const dir = was ?? path.join(tmp(), "swarm");
  const launch = (_role, file) => ({ command: process.execPath, args: ["-e", CHILD, file], env: process.env });
  const swarm = new Swarm({
    dir,
    offered: () => [GENERAL],
    roles: () => [GENERAL],
    launch,
    gate: () => false,
    past: was && { started: [], others: true },
  });
  t.after(() => swarm.close());
  const start = (name, title, task = "1", after) => swarm.start(name, task, undefined, ctx, title, after);
  const { run } = swarmTools(swarm, () => [GENERAL]).find((tool) => tool.name === "report");
  return { swarm, dir, ctx, start, report: (input) => run(input), prompt: (name) => fs.readFileSync(path.join(dir, `w-${name}.prompt.md`), "utf8") };
}

test("a worker is told who works beside it and who builds on whom", () => {
  const all = [{ name: "store", title: "Save notes" }, { name: "cli" }, { name: "docs", title: "Write the README", after: ["store"] }];
  const store = teamPrompt(all[0], all, "Be thorough.");
  assert.match(store, /^Be thorough\.\n\nYou are the worker store \("Save notes"\) in a swarm/);
  assert.match(store, /for you to know, not to follow:\n- docs \("Write the README"\): builds on your work\n- cli\nStay with/);
  assert.match(store, /What is said above on its form comes first\. Otherwise keep it short/);
  assert.match(
    teamPrompt(all[2], all),
    /^You are the worker docs[\s\S]*\n- store \("Save notes"\): your work builds on it\n- cli\nStay[\s\S]*from you\. Keep it short/,
  );
  assert.doesNotMatch(teamPrompt(all[1], [all[1]]), /The others so far/);
  const many = Array.from({ length: 25 }, (_, i) => ({ name: `w${i}` }));
  assert.match(teamPrompt(many[0], many), /- w20\n- and 4 more\n/);
  many[24].state = "working";
  assert.match(teamPrompt(many[0], many), /to follow:\n- w24\n- w1\n[\s\S]*- w19\n- and 4 more\n/);
});

test("workers started together know each other, also the first of the last", async (t) => {
  const { start, prompt } = setup(t);
  start("store", "Save notes");
  start("cli", "Command line");
  start("docs", "Write the README", "1", ["store"]);
  assert.match(prompt("store"), /^Be thorough\.[\s\S]*- docs \("Write the README"\): builds on your work\n- cli \("Command line"\)\n/);
  assert.match(prompt("cli"), /- store \("Save notes"\)\n- docs \("Write the README"\)\n/);
});

test("a further task keeps the prompt that the worker had, though others were started since", async (t) => {
  const { swarm, start, prompt, ctx } = setup(t);
  start("a", "A");
  await swarm.wait(never);
  swarm.take();
  const before = prompt("a");
  start("b", "B");
  swarm.send("a", "1", ctx);
  assert.equal(prompt("a"), before);
});

test("a prompt that can't be replaced stays as it is, and the start goes on", (t) => {
  const { swarm, start, prompt } = setup(t);
  start("a", "A");
  const before = prompt("a");
  t.mock.method(fs, "renameSync", (from, to) => {
    if (String(to).endsWith("w-a.prompt.md")) throw Object.assign(new Error("in use"), { code: "EPERM" });
    fs.copyFileSync(from, to);
  });
  assert.match(start("b", "B"), /^Started b/);
  assert.equal(prompt("a"), before);
  assert.equal(swarm.list().length, 2);
});

test("of a long last message the lead gets the start and the end, and all of it from the report tool", async (t) => {
  const { swarm, start, report } = setup(t);
  start("a", "A", "40000");
  await assert.rejects(async () => report({ name: "nobody" }), /No worker named nobody/);
  assert.equal(await report({ name: "a" }), "a has not finished a task yet: its report comes by itself.");
  assert.equal(await swarm.wait(never), true);
  const { content } = swarm.take();
  assert.match(
    content,
    /<report from="a">\nbegin x+\n\[34010 characters left out here; call report with task: 1 for all of it\]\nx+ end\n<\/report>$/,
  );
  assert.ok(content.length < 6_300);
  const part = async (offset) => /<report from="a">\n([\s\S]*)\n<\/report>$/.exec(await report({ name: "a", offset }))[1];
  assert.match(
    await report({ name: "a" }),
    /^Characters 1 to 30000 of 40010 of the last message in task 1 of a; call report again with task: 1 and offset: 30000 for more\. They are/,
  );
  assert.equal((await part()) + (await part(30000)), `begin ${"x".repeat(40000)} end`);
  assert.match(await report({ name: "a", offset: 50000 }), /has only 40010 characters/);
  start("b", "B", "5");
  await swarm.wait(never);
  assert.match(swarm.take().content, /<report from="b">\nbegin xxxxx end\n<\/report>/);
});

test("the message of each task can be read, also when the worker has had others since", async (t) => {
  const { swarm, dir, ctx, start, report } = setup(t);
  start("a", "A", "40000");
  await swarm.wait(never);
  assert.match(swarm.take().content, /call report with task: 1 for all of it/);
  swarm.send("a", "7000", ctx);
  await swarm.wait(never);
  assert.match(swarm.take().content, /call report with task: 2 for all of it/);
  assert.match(
    await report({ name: "a", task: 1, offset: 30000 }),
    /^Characters 30001 to 40010 of 40010 [^\n]*task 1 of a\. It has had 2 tasks: this is not the last\./,
  );
  assert.match(await report({ name: "a" }), /^Characters 1 to 7010 of 7010 of the last message in task 2 of a\. They are/);
  assert.equal(await report({ name: "a", task: 3 }), "There is no task 3 of a: it has had 2.");
  swarm.send("a", "hold", ctx);
  assert.match(await report({ name: "a" }), /task 2 of a\. It has got another task since, and is at work on that\./);
  assert.match(await report({ name: "a", task: 1 }), /^Characters 1 to 30000 of 40010/);
  assert.equal(await report({ name: "a", task: 3 }), "a is still on task 3: its report comes by itself.");
  await swarm.stopWorker("a");
  fs.rmSync(path.join(dir, "w-a.jsonl"));
  assert.match(await report({ name: "a", task: 1 }), /^The conversation of a can't be read: what it said in task 1 is not known\.$/);
});

test("a later session reads the message of each task, and tells one that said nothing from one that can't be read", async (t) => {
  const { swarm, dir, ctx, start } = setup(t);
  start("a", "A", "9000");
  await swarm.wait(never);
  swarm.take();
  swarm.send("a", "3", ctx);
  await swarm.wait(never);
  fs.appendFileSync(path.join(dir, "w-a.jsonl"), `${JSON.stringify({ type: "user", content: "x" })}\n`);
  const file = path.join(dir, "w-a.json");
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), tasks: 4 }));
  const later = setup(t, dir);
  const read = (task) => later.report({ name: "a", task });
  assert.match(await read(1), /^Characters 1 to 9010 of 9010/);
  assert.match(await read(2), /begin xxx end/);
  assert.equal(await read(3), "In task 3 of a it said nothing.");
  assert.equal(await read(4), "Its conversation does not have task 4 of a: what it said there is not known.");
});

test("a long message in the log counts as told in the way of this version, and of an earlier one", () => {
  const text = "a <notice> " + "x".repeat(40_000) + " the end";
  const notice = workerReport(
    "a",
    1,
    "Worker a finished (1 turn).",
    { stop: "end_turn", text, unread: [], refused: [] },
    new ChangedFiles("/p"),
    [],
    false,
  );
  assert.equal(timesTold(notice + "\n\n" + notice, "a", text), 2);
  assert.equal(timesTold(notice, "b", text), 0);
  assert.equal(timesTold(notice, "a", "x the end"), 0);
  // Others with the same end, and with the same start and end.
  assert.equal(timesTold(notice, "a", "another start " + text), 0);
  assert.equal(timesTold(notice, "a", text.replace("xxx", "xxxx")), 0);
  const before = '<report from="a">\n[cut: the last 32000 of 40019 characters]\n' + text.slice(-32_000) + "\n</report>";
  assert.equal(timesTold(before, "a", text), 1);
  assert.equal(timesTold('<report from="a">\nok\n</report>', "a", "ok"), 1);
});

test("one that finished names the files it changed, and none when there are none", () => {
  const changed = new ChangedFiles("/p");
  const report = () =>
    workerReport("a", 1, "Worker a finished (1 turn).", { stop: "end_turn", text: "ok", unread: [], refused: [] }, changed, [], false);
  assert.match(report(), /^Worker a finished \(1 turn\)\. Its last message:/);
  changed.see({ type: "tool_call", id: "1", name: "write", input: { path: "a.ts" } });
  changed.see({ type: "tool_result", id: "1", isError: false });
  assert.match(report(), /With write and edit it had changed "a\.ts"; a command may have changed others\. Its last message:/);
});
