// The requests of `pure --rpc` about sessions (modes/rpc-requests.ts): sessions, open, rename, name, reset, and --save.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { SessionStore } from "../dist/session/store.js";
import { api, client, start, tmp, toolThenDone } from "./cli-harness.mjs";

const user = (content) => ({ type: "user", content });
const usage = { input_tokens: 5, output_tokens: 2 };
const says = (text) => ({ type: "model_response", message: { role: "assistant", content: [{ type: "text", text }], usage } });
const done = { type: "done", result: "", stopReason: "end_turn", turns: 1, usage: {} };
/** A session saved for `cwd`. */
const saved = (cwd, id, log) => new SessionStore(process.env.PURE_HOME, cwd).save(id, log, "anthropic/x", 1);

describe("--rpc: sessions", () => {
  test("sessions: this directory's, or another's; no other session is opened by that", async () => {
    const [cwd, other] = [tmp(), tmp()];
    saved(cwd, "aaaaaaaa", [user("older")]);
    saved(cwd, "bbbbbbbb", [user("newer")]);
    fs.utimesSync(new SessionStore(process.env.PURE_HOME, cwd).file("bbbbbbbb"), new Date(), new Date(Date.now() + 60_000));
    saved(other, "cccccccc", [user("elsewhere")]);
    const c = await client(["-C", cwd]);
    const here = await c.ask({ type: "sessions" });
    assert.equal(here.cwd, cwd);
    assert.deepEqual(
      here.sessions.map((s) => [s.id, s.title, s.turns]),
      [
        ["bbbbbbbb", "newer", 1],
        ["aaaaaaaa", "older", 1],
      ],
    );
    const there = await c.ask({ type: "sessions", cwd: other });
    assert.equal(there.cwd, other);
    assert.deepEqual(
      there.sessions.map((s) => s.id),
      ["cccccccc"],
    );
    assert.deepEqual((await c.ask({ type: "sessions", cwd: path.join(other, "none") })).sessions, []);
    assert.match((await c.ask({ type: "sessions", cwd: "src" })).message, /absolute path/);
    assert.match((await c.ask({ type: "open", id: "cccccccc" })).message, /no saved session "cccccccc" for this directory/);
    await c.close();
  });

  test("open: the whole conversation with how each task ended, and the next task continues it", async () => {
    const cwd = tmp();
    const tasks = Array.from({ length: 12 }, (_, i) => [user(`task ${i}`), says(`answer ${i}`), done]).flat();
    const failure = { type: "failure", message: "no answer", retryable: true, time: 2 };
    saved(cwd, "aaaaaaaa", [...tasks, user("last"), { type: "retry", reason: "stalled", time: 1 }, failure]);
    const bodies = [];
    api.reply = (body) => (bodies.push(body), { text: "ok" });
    const c = await client(["-C", cwd]);
    const { type, state, events } = await c.ask({ type: "open", id: "aaaaaaaa" });
    assert.equal(type, "opened");
    assert.deepEqual([state.type, state.session, state.title, state.stats.tasks], ["state", "aaaaaaaa", "task 0", 12]);
    assert.equal(events.filter((e) => e.type === "user").length, 13, "all tasks, not the last 10");
    assert.deepEqual(
      events.slice(0, 4).map((e) => e.type),
      ["user", "text", "model_response", "done"],
    );
    assert.deepEqual(events.slice(-2), [user("last"), failure]);
    await c.run("go on");
    assert.match(JSON.stringify(bodies.at(-1).messages), /task 0.*go on/);
    await c.close();
    const [meta] = new SessionStore(process.env.PURE_HOME, cwd).list();
    assert.deepEqual([meta.id, meta.turns], ["aaaaaaaa", 14]);
  });

  test("open: the session that is open, after another pure went on with it (#257)", async () => {
    const cwd = tmp();
    saved(cwd, "aaaaaaaa", [user("t1"), says("one"), done]);
    const c = await client(["-C", cwd, "--resume", "aaaaaaaa"]);
    const store = new SessionStore(process.env.PURE_HOME, cwd);
    store.save("aaaaaaaa", [...store.load("aaaaaaaa"), user("from other")], "x", 1);
    const { state, events } = await c.ask({ type: "open", id: "aaaaaaaa" });
    assert.equal(state.session, "aaaaaaaa");
    assert.deepEqual(events.at(-1), user("from other"));
    await c.close();
    assert.deepEqual(store.load("aaaaaaaa").at(-1), user("from other"));
    assert.equal(store.list().length, 1);
  });

  test("open: an id is taken whole, and an unknown or unreadable session changes nothing", async () => {
    const cwd = tmp();
    saved(cwd, "aaaaaaaa", [user("good")]);
    saved(cwd, "bbbbbbbb", [user("bad")]);
    fs.writeFileSync(new SessionStore(process.env.PURE_HOME, cwd).file("bbbbbbbb"), "not a log\n");
    const c = await client(["-C", cwd, "--resume", "aaaaaaaa"]);
    assert.equal(c.ready.session, "aaaaaaaa");
    for (const id of ["1", "aaaa", "../aaaaaaaa"]) assert.match((await c.ask({ type: "open", id })).message, /^no saved session/);
    assert.match((await c.ask({ type: "open" })).message, /open needs a non-empty string "id"/);
    assert.equal((await c.ask({ type: "open", id: "bbbbbbbb" })).message, "session bbbbbbbb cannot be read");
    assert.equal((await c.ask({ type: "state" })).session, "aaaaaaaa");
    await c.close();
    for (const args of [["--session", path.join(cwd, "s.jsonl")], ["--no-session"]]) {
      const own = await client(["-C", cwd, ...args]);
      assert.match((await own.ask({ type: "open", id: "aaaaaaaa" })).message, new RegExp(args[0]));
      await own.close();
    }
  });

  test("while a task runs: reads are answered; set, open and reset are busy", async () => {
    const cwd = tmp();
    saved(cwd, "aaaaaaaa", [user("one")]);
    api.reply = toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "x" } });
    const c = await client(["-C", cwd]);
    c.send({ type: "prompt", content: "go" });
    await c.event("approval_request"); // the task waits here
    assert.equal((await c.ask({ type: "state" })).running, true);
    assert.equal((await c.ask({ type: "sessions" })).sessions.length, 1);
    assert.equal((await c.ask({ type: "models" })).type, "models");
    for (const msg of [{ type: "set", effort: "low" }, { type: "open", id: "aaaaaaaa" }, { type: "reset" }])
      assert.equal((await c.ask(msg)).message, "busy", msg.type);
    c.send({ type: "approve", id: "t1", allow: false });
    await c.event("done");
    await c.close();
  });

  test("--save: a conversation started over --rpc is saved at each step, listed, and opened by the next process", async () => {
    const cwd = tmp();
    api.reply = toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "x" } });
    const c = await client(["-C", cwd, "--save"]);
    const { session } = c.ready;
    assert.match(session, /^[0-9a-f]{8}$/);
    assert.deepEqual((await c.ask({ type: "sessions" })).sessions, [], "nothing is written before the first task");
    c.send({ type: "prompt", content: "write\n x.txt" });
    await c.event("approval_request");
    const list = async (from) => (await from.ask({ type: "sessions" })).sessions.map((s) => [s.id, s.title]);
    assert.deepEqual(await list(c), [[session, "write x.txt"]], "saved while the task runs");
    c.send({ type: "approve", id: "t1", allow: true });
    await c.event("done");
    const second = (await c.ask({ type: "reset" })).session;
    assert.notEqual(second, session);
    api.reply = () => ({ text: "hello" });
    c.send({ type: "prompt", content: "another one" });
    await c.close(); // with its input closed, it finishes the task and saves it

    const next = await client(["-C", cwd, "--save"]);
    assert.deepEqual(
      (await list(next)).sort(),
      [
        [session, "write x.txt"],
        [second, "another one"],
      ].sort(),
    );
    const { state, events } = await next.ask({ type: "open", id: session });
    assert.deepEqual([state.session, state.title, state.stats.tasks], [session, "write x.txt", 1]);
    const types = events.map((e) => e.type).filter((t) => t !== "instructions" && t !== "notice");
    assert.deepEqual(types, ["user", "tool_call", "model_response", "approval", "tool_result", "text", "model_response", "done"]);
    await next.close();
  });

  test("--save: not with --no-session or --session; without it nothing is saved", async () => {
    const cwd = tmp();
    for (const [args, name] of [
      [["--no-session"], "--no-session"],
      [["--session", "s.jsonl"], "--session <file>"],
    ]) {
      const p = start(["--rpc", "--save", ...args, "-C", cwd]);
      assert.equal(await p.exited, 2);
      assert.equal(p.stderr(), `pure: --save and ${name} don't go together\n`);
    }
    api.reply = () => ({ text: "hello" });
    const c = await client(["-C", cwd]);
    await c.run("hi");
    assert.deepEqual((await c.ask({ type: "sessions" })).sessions, []);
    await c.close();
  });

  test("rename: names the saved session; one that is not saved has no title", async () => {
    const cwd = tmp();
    saved(cwd, "aaaaaaaa", [user("first prompt")]);
    const c = await client(["-C", cwd]);
    assert.match((await c.ask({ type: "rename", title: "x" })).message, /not a saved session/);
    await c.ask({ type: "open", id: "aaaaaaaa" });
    assert.equal((await c.ask({ type: "rename", title: "  a\n name " })).title, "a name");
    assert.match((await c.ask({ type: "rename", title: " " })).message, /non-empty string "title"/);
    assert.equal((await c.ask({ type: "sessions" })).sessions[0].title, "a name");
    // A name given before the first save stays with that conversation.
    await c.ask({ type: "reset" });
    assert.equal((await c.ask({ type: "rename", title: "never used" })).title, "never used");
    assert.equal((await c.ask({ type: "open", id: "aaaaaaaa" })).state.title, "a name");
    await c.close();
  });

  test("name: the model names a saved conversation while its task goes on, only when asked", async () => {
    const names = [];
    let give;
    api.reply = (body) => {
      if (!body.system.startsWith("You name conversations"))
        return toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "x" } })(body);
      names.push(body);
      return new Promise((ok) => (give = () => ok({ text: '"Write x.txt."' })));
    };
    const c = await client(["-C", tmp(), "--save"]);
    const { session } = c.ready;
    c.send({ type: "prompt", content: "write x" });
    await c.event("approval_request");
    assert.equal(names.length, 0);
    c.send({ type: "name", req: "n" });
    // The other lines are read meanwhile.
    while (!give) assert.equal((await c.ask({ type: "state" })).title, "write x");
    give();
    assert.deepEqual(await c.until((l) => l.req === "n"), { type: "name", session, title: "Write x.txt", req: "n" });
    assert.deepEqual(names[0].messages, [{ role: "user", content: '{"message":"write x"}' }]);
    c.send({ type: "approve", id: "t1", allow: false });
    await c.event("done");
    const { title, stats } = await c.ask({ type: "state" });
    assert.deepEqual([title, stats.turns], ["Write x.txt", 2]);
    assert.equal((await c.ask({ type: "name" })).title, "Write x.txt");
    assert.equal(names.length, 1);
    await c.close();
  });

  test("name: refused for a conversation that is not saved, and without a provider", async () => {
    const c = await client(["-C", tmp()]);
    assert.match((await c.ask({ type: "name" })).message, /not a saved session/);
    await c.close();
    const none = await client(["-C", tmp()], { ANTHROPIC_API_KEY: "" });
    assert.equal((await none.ask({ type: "name" })).message, "no provider is set up");
    await none.close();
  });

  test("reset: silent without a req, the new state with one", async () => {
    const cwd = tmp();
    saved(cwd, "aaaaaaaa", [user("one"), says("two"), done]);
    const c = await client(["-C", cwd, "--resume", "aaaaaaaa"]);
    c.send({ type: "reset" });
    const state = await c.ask({ type: "state" });
    assert.equal(c.seen.length, 1, "nothing for the reset itself");
    assert.notEqual(state.session, "aaaaaaaa");
    const again = await c.ask({ type: "reset" });
    assert.deepEqual([again.type, again.title, again.stats.tasks], ["state", "", 0]);
    assert.notEqual(again.session, state.session);
    await c.close();
  });
});
