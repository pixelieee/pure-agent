// The `compact` request of `pure --rpc` (modes/rpc-requests.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { SessionStore } from "../dist/session/store.js";
import { api, client, tmp } from "./cli-harness.mjs";

const SUMMARY = "## Goal\nSUMMARY\n## Progress\n## Next Steps";
const last = (body) => JSON.stringify(body.messages.at(-1));
const asksSummary = (body) => /compact the conversation so far/i.test(last(body));
/** A small window, so that two long answers leave something to summarize. */
const small = () => (api.models = [{ id: "claude-a", max_input_tokens: 50_000 }]);
const open = (cwd, env) => client(["-C", cwd, "-m", "claude-a", "--save"], env);

describe("--rpc compact", () => {
  test("summarizes with the focus, saves it, and what is sent meanwhile comes after it", async () => {
    small();
    const [cwd, bodies] = [tmp(), []];
    api.reply = (body) => (bodies.push(body), { text: asksSummary(body) ? SUMMARY : "y".repeat(4000) });
    const c = await open(cwd, { PURE_HOME: tmp() });
    await c.ask({ type: "models" });
    assert.match((await c.ask({ type: "compact" })).message, /^nothing to compact yet$/);
    assert.match((await c.ask({ type: "compact", focus: 1 })).message, /non-empty string "focus"/);
    await c.run("one");
    await c.run("two");

    c.send({ type: "compact", focus: "the file names", req: "c" });
    c.send({ type: "prompt", content: "three" });
    const line = await c.until((l) => l.req === "c" || l.event);
    assert.equal(line.type, "compacted", "nothing of the task before it");
    assert.ok(line.after < line.before, `${line.before} -> ${line.after}`);
    assert.deepEqual([line.state.type, line.state.running], ["state", false]);
    await c.event("done");
    assert.match(last(bodies.find(asksSummary)), /the file names/);
    assert.match(JSON.stringify(bodies.at(-1).messages[0]), /SUMMARY/, "the next task goes on from the summary");
    await c.close();
  });

  test("closing the input ends pure, also when the summary never comes", async () => {
    small();
    const [home, cwd] = [tmp(), tmp()];
    let asked;
    const reached = new Promise((resolve) => (asked = resolve));
    api.reply = (body) => (asksSummary(body) ? (asked(), new Promise(() => {})) : { text: "y".repeat(4000) });
    const c = await open(cwd, { PURE_HOME: home });
    await c.ask({ type: "models" });
    await c.run("one");
    await c.run("two");
    const { session } = await c.ask({ type: "state" });
    c.send({ type: "compact", req: "c" });
    c.send({ type: "state", req: "s" });
    await reached;
    await c.close();
    const lines = [await c.until((l) => l.req), await c.until((l) => l.req)];
    assert.match(lines[0].message, /^Compaction failed: /);
    assert.deepEqual([lines[1].type, lines[1].stats.tasks], ["state", 2], "what was sent before the end is still read");
    const log = new SessionStore(home, cwd).load(session);
    assert.equal(
      log.some((e) => e.type === "compaction" && e.ok),
      false,
    );
  });

  test("busy while a task runs, or while a message that may start one is being answered", async () => {
    small();
    const held = {};
    const hold = (name) => new Promise((resolve) => (held[name] = () => resolve({ text: name })));
    const asked = {};
    const reached = (name) => new Promise((resolve) => (asked[name] = resolve));
    const [task, aside] = [reached("task"), reached("aside")];
    api.reply = (body) => {
      const name = /late one/.test(last(body)) ? "aside" : "task";
      const answer = hold(name);
      asked[name]();
      return answer;
    };
    const c = await open(tmp(), { PURE_HOME: tmp() });
    c.send({ type: "prompt", content: "go" });
    await task;
    assert.equal((await c.ask({ type: "compact" })).message, "busy");
    c.send({ type: "aside", content: "late one", steer: true, req: "a" });
    await aside;
    held.task();
    await c.event("done");
    while ((await c.ask({ type: "state" })).running);
    assert.equal((await c.ask({ type: "compact" })).message, "busy");
    api.reply = () => ({ text: "ok" });
    held.aside();
    assert.equal((await c.until((l) => l.req === "a")).steered, true);
    await c.event("done");
    await c.close();
  });

  test("a summary that fails, or a hook that refuses, is an error, and the conversation goes on", async () => {
    small();
    const [home, cwd] = [tmp(), tmp()];
    const flag = path.join(home, "refuse");
    const command = [process.execPath, "-e", `if(require("fs").existsSync(${JSON.stringify(flag)})){console.error("not now");process.exit(2)}`];
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ hooks: { PreCompact: [{ hooks: [{ type: "command", command }] }] } }));
    api.reply = (body) => (asksSummary(body) ? { text: "" } : { text: "y".repeat(4000) });
    const c = await open(cwd, { PURE_HOME: home });
    await c.ask({ type: "models" });
    await c.run("one");
    await c.run("two");
    assert.match((await c.ask({ type: "compact" })).message, /^Compaction failed: /);
    fs.writeFileSync(flag, "");
    assert.match((await c.ask({ type: "compact" })).message, /^A PreCompact hook refused to compact: .*not now/);
    await c.run("three");
    const { session, stats } = await c.ask({ type: "state" });
    assert.equal(stats.tasks, 3);
    await c.close();
    const log = new SessionStore(home, cwd).load(session);
    assert.equal(
      log.some((e) => e.type === "compaction" && e.ok),
      false,
    );
  });
});
