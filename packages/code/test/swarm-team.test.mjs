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

/** A worker that says its task again, as often as the task's last word says. */
const CHILD = `const say = (event) => console.log(JSON.stringify({ seq: 0, agent: "agent", time: 0, event }));
  require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
    const m = JSON.parse(l);
    if (m.type !== "prompt") return;
    say({ type: "user", content: m.content });
    const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
    say({ type: "done", stopReason: "end_turn", turns: 1, result: "begin " + "x".repeat(Number(m.content)) + " end", usage });
  });`;

function setup(t) {
  const ctx = { agent: "agent", signal: new AbortController().signal, emit: () => {}, attach: () => () => {} };
  const dir = path.join(tmp(), "swarm");
  const launch = () => ({ command: process.execPath, args: ["-e", CHILD], env: process.env });
  const swarm = new Swarm({ dir, offered: () => [GENERAL], roles: () => [GENERAL], launch, gate: () => false });
  t.after(() => swarm.close());
  const start = (name, title, task = "1", after) => swarm.start(name, task, undefined, ctx, title, after);
  return { swarm, ctx, start, prompt: (name) => fs.readFileSync(path.join(dir, `w-${name}.prompt.md`), "utf8") };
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
  const { swarm, start } = setup(t);
  const report = swarmTools(swarm, () => [GENERAL]).find((tool) => tool.name === "report");
  start("a", "A", "40000");
  await assert.rejects(async () => report.run({ name: "nobody" }), /No worker named nobody/);
  assert.equal(await report.run({ name: "a" }), "a has said nothing yet.");
  assert.equal(await swarm.wait(never), true);
  const { content } = swarm.take();
  assert.match(content, /<report from="a">\nbegin x+\n\[34010 characters left out here; the report tool has all of it\]\nx+ end\n<\/report>$/);
  assert.ok(content.length < 6_300);
  const part = async (from) => /<report from="a">\n([\s\S]*)\n<\/report>$/.exec(await report.run({ name: "a", from }))[1];
  assert.match(await report.run({ name: "a" }), /^Characters 1 to 30000 of 40010; call report again with from: 30000 for more\./);
  assert.equal((await part()) + (await part(30000)), `begin ${"x".repeat(40000)} end`);
  assert.match(await report.run({ name: "a", from: 50000 }), /has only 40010 characters/);
  start("b", "B", "5");
  await swarm.wait(never);
  assert.match(swarm.take().content, /<report from="b">\nbegin xxxxx end\n<\/report>/);
});

test("a long message in the log counts as told in the way of this version, and of an earlier one", () => {
  const text = "a <notice> " + "x".repeat(40_000) + " the end";
  const notice = workerReport("a", "Worker a finished (1 turn).", { stop: "end_turn", text, unread: [] }, new ChangedFiles("/p"), [], false);
  assert.equal(timesTold(notice + "\n\n" + notice, "a", text), 2);
  assert.equal(timesTold(notice, "b", text), 0);
  assert.equal(timesTold(notice, "a", "x the end"), 0);
  const before = '<report from="a">\n[cut: the last 32000 of 40019 characters]\n' + text.slice(-32_000) + "\n</report>";
  assert.equal(timesTold(before, "a", text), 1);
  assert.equal(timesTold('<report from="a">\nok\n</report>', "a", "ok"), 1);
});

test("one that finished names the files it changed, and none when there are none", () => {
  const changed = new ChangedFiles("/p");
  const report = () => workerReport("a", "Worker a finished (1 turn).", { stop: "end_turn", text: "ok", unread: [] }, changed, [], false);
  assert.match(report(), /^Worker a finished \(1 turn\)\. Its last message:/);
  changed.see({ type: "tool_call", id: "1", name: "write", input: { path: "a.ts" } });
  changed.see({ type: "tool_result", id: "1", isError: false });
  assert.match(report(), /With write and edit it had changed "a\.ts"; a command may have changed others\. Its last message:/);
});
