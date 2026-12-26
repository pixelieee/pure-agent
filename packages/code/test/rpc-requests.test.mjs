// The requests of `pure --rpc` (modes/rpc-requests.ts): state, set, models, sessions, open, rename, reset, providers, setup, aside, and `req`.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { findShell } from "@pure-agent/core";
import { stubServer } from "../../../test/helpers.mjs";
import { SessionStore } from "../dist/session/store.js";
import { api, baseURL, client, start, tmp, toolThenDone } from "./cli-harness.mjs";

/** The shell tool runs bash here: "always" then takes commands apart. Else it is Windows PowerShell. */
const bash = findShell().name === "bash";

const user = (content) => ({ type: "user", content });
/** A picture, as far as pure looks at it: the first bytes are a PNG's. */
const data = Buffer.from("\x89PNG\r\n\x1a\n and more", "latin1").toString("base64");
const usage = { input_tokens: 5, output_tokens: 2 };
const says = (text) => ({ type: "model_response", message: { role: "assistant", content: [{ type: "text", text }], usage } });
const done = { type: "done", result: "", stopReason: "end_turn", turns: 1, usage: {} };
/** A session saved for `cwd`. */
const saved = (cwd, id, log) => new SessionStore(process.env.PURE_HOME, cwd).save(id, log, "anthropic/x", 1);

describe("--rpc requests", () => {
  test("state: the model, the session and its numbers; ready has effort and session", async () => {
    const cwd = tmp();
    api.reply = () => ({ text: "hello" });
    const c = await client(["-C", cwd, "-m", "claude-a", "-e", "low"]);
    assert.equal(c.ready.effort, "low");
    assert.equal(c.ready.session, null);
    assert.deepEqual(await c.ask({ type: "state" }), {
      type: "state",
      provider: "anthropic",
      model: "claude-a",
      effort: "low",
      mode: "ask",
      session: null,
      title: "",
      cwd,
      running: false,
      swarm: false,
      stats: { tasks: 0, turns: 0, input: 0, output: 0, cacheRead: 0, context: 0 },
      contextWindow: null,
      req: 1,
    });
    await c.run("go");
    const { stats, running } = await c.ask({ type: "state" });
    assert.deepEqual([stats.tasks, stats.turns, running], [1, 1, false]);
    await c.close();
  });

  test("an error carries the req of the line that caused it; a req that is no string or number is refused", async () => {
    const c = await client(["-C", tmp()]);
    assert.equal((await c.ask({ type: "bogus" })).message, "unknown type: bogus");
    assert.equal((await c.ask({ type: "toString" })).message, "unknown type: toString");
    assert.equal((await c.ask({ type: "interrupt" })).message, "nothing is running");
    assert.equal((await c.ask({ type: "prompt" })).message, 'prompt needs a non-empty string "content"');
    c.send({ type: "state", req: "a" });
    c.send({ type: "state", req: { a: 1 } });
    c.send({ type: "state" });
    await c.ask({ type: "state" });
    const [named, refused, without] = c.seen.slice(-4);
    assert.equal(named.req, "a");
    assert.deepEqual(refused, { type: "error", message: '"req" must be a string or a number' });
    assert.equal(without.type, "state");
    assert.equal("req" in without, false);
    await c.close();
  });

  test("set: changes the model and effort for the next task, and no settings file", async () => {
    const home = tmp();
    const bodies = [];
    api.reply = (body) => (bodies.push(body), { text: "ok" });
    const c = await client(["-C", tmp(), "-m", "claude-a", "-e", "low"], { PURE_HOME: home });
    const state = await c.ask({ type: "set", model: "anthropic/claude-b", effort: "medium" });
    assert.deepEqual([state.type, state.provider, state.model, state.effort], ["state", "anthropic", "claude-b", "medium"]);
    await c.run("go");
    assert.equal(bodies.at(-1).model, "claude-b");
    assert.equal(bodies.at(-1).output_config.effort, "medium");
    for (const [msg, why] of [
      [{}, /set needs "model", "effort", "mode" or "swarm"/],
      [{ model: "" }, /non-empty string "model"/],
      [{ model: "a b" }, /no spaces/],
      [{ model: "openai/" }, /^"model" needs an id after "openai\/"$/],
      [{ model: "claude-c", effort: "huge" }, /effort is one of/],
      [{ model: "openai/gpt-x", effort: "high" }, /OPENAI_API_KEY/],
    ])
      assert.match((await c.ask({ type: "set", ...msg })).message, why);
    const after = await c.ask({ type: "state" });
    assert.deepEqual([after.model, after.effort], ["claude-b", "medium"], "a refused set changes nothing");
    await c.close();
    assert.equal(fs.existsSync(path.join(home, "config.json")), false);
  });

  test("models: what the provider says of each; the state then knows the window", async () => {
    api.models = [
      {
        id: "claude-a",
        display_name: "Claude A",
        max_input_tokens: 200_000,
        capabilities: { effort: { supported: true, low: { supported: true }, high: { supported: true } } },
      },
      { id: "claude-b" },
    ];
    const c = await client(["-C", tmp(), "-m", "claude-a"], { PURE_HOME: tmp() });
    const { models } = await c.ask({ type: "models" });
    assert.deepEqual(models, [
      { provider: "anthropic", id: "claude-a", name: "Claude A", contextWindow: 200_000, efforts: ["low", "high"] },
      { provider: "anthropic", id: "claude-b" },
    ]);
    assert.equal((await c.ask({ type: "state" })).contextWindow, 200_000);
    assert.equal((await c.ask({ type: "set", effort: "medium" })).effort, "low", "the nearest level the model takes");
    await c.close();
  });

  test("set with a model alone: the effort in the reply is the one that is sent (#257)", async () => {
    api.models = [{ id: "small", capabilities: { effort: { supported: true, low: { supported: true }, high: { supported: true } } } }];
    const bodies = [];
    api.reply = (body) => (bodies.push(body), { text: "ok" });
    const c = await client(["-C", tmp(), "-m", "large", "-e", "max"], { PURE_HOME: tmp() });
    await c.ask({ type: "models" });
    assert.equal((await c.ask({ type: "state" })).effort, "max");
    assert.equal((await c.ask({ type: "set", model: "small" })).effort, "high");
    await c.run("go");
    assert.equal(bodies.at(-1).output_config.effort, "high");
    // The level the client gave counts again with a model that takes it, also when it was given to one that does not.
    assert.equal((await c.ask({ type: "set", effort: "max" })).effort, "high");
    assert.equal((await c.ask({ type: "set", model: "large" })).effort, "max");
    await c.run("go on");
    assert.equal(bodies.at(-1).output_config.effort, "max");
    await c.close();
  });

  test("models: asked again after a failure, and for a provider that set switched to (#257)", async (t) => {
    let up = false;
    const stub = await stubServer(() => (up ? { body: { data: [{ id: "gpt-x" }] } } : { status: 401, body: { error: { message: "no" } } }));
    t.after(() => stub.close());
    api.models = [{ id: "claude-a" }];
    const c = await client(["-C", tmp(), "-P", "openai", "-m", "gpt-x"], { PURE_HOME: tmp(), OPENAI_API_KEY: "k", OPENAI_BASE_URL: stub.url });
    const ids = async () => (await c.ask({ type: "models" })).models.map((m) => `${m.provider}/${m.id}`);
    assert.deepEqual(await ids(), []);
    up = true;
    assert.deepEqual(await ids(), ["openai/gpt-x"]);
    await c.ask({ type: "set", model: "anthropic/claude-a" });
    assert.deepEqual(await ids(), ["openai/gpt-x", "anthropic/claude-a"]);
    await c.close();
  });

  test("a model endpoint that never answers does not hold up SessionEnd or the exit (#257)", async (t) => {
    let asked;
    const request = new Promise((resolve) => (asked = resolve));
    const stub = await stubServer((req) => (req.method === "GET" ? (asked(), new Promise(() => {})) : { status: 400 }));
    t.after(() => stub.close());
    const home = tmp();
    const mark = path.join(home, "ended");
    const command = [process.execPath, "-e", "fs.writeFileSync(process.argv[1], '')", mark];
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: "command", command }] }] } }));
    const c = await client(["-C", tmp()], { PURE_HOME: home, PURE_HOOK_DEPTH: "", ANTHROPIC_BASE_URL: stub.url });
    c.send({ type: "prompt", content: "go" }); // SessionEnd is for a conversation that began
    await c.event("failure");
    c.send({ type: "models" });
    await request;
    const closed = Date.now();
    await c.close();
    assert.ok(Date.now() - closed < 12_000, "less than the 15 s that a model list may take");
    assert.ok(fs.existsSync(mark));
  });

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

  test("modes: ask to begin with, whatever the settings say; each decides as in the TUI", async () => {
    const [home, cwd] = [tmp(), tmp()];
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ mode: "auto" }));
    const bodies = [];
    const c = await client(["-C", cwd], { PURE_HOME: home });
    assert.equal((await c.ask({ type: "state" })).mode, "ask");
    /** One task that makes this call: whether it asked, and what the model got back. A call that asks is denied. */
    const call = async (tool) => {
      let n = 0;
      api.reply = (body) => (bodies.push(body), n++ === 0 ? { tool: { id: "t1", ...tool } } : { text: "done" });
      const from = c.seen.length;
      c.send({ type: "prompt", content: "go" });
      const first = await c.event("approval_request", "tool_result");
      if (first.type === "approval_request") c.send({ type: "approve", id: "t1", allow: false });
      await c.event("done");
      const result = c.seen.slice(from).find((l) => l.event?.type === "tool_result").event;
      return { asked: first.type === "approval_request", reason: first.reason, result };
    };
    const write = { name: "write", input: { path: "a.txt", content: "a" } };
    const shell = { name: "shell", input: { command: "echo hi" } };
    const hook = { name: "write", input: { path: ".git/hooks/pre-commit", content: "x" } };
    assert.equal((await call(write)).asked, true);

    assert.equal((await c.ask({ type: "set", mode: "accept-edits" })).mode, "accept-edits");
    assert.deepEqual([(await call(write)).asked, (await call(shell)).asked], [false, true]);
    assert.equal(fs.readFileSync(path.join(cwd, "a.txt"), "utf8"), "a");

    await c.ask({ type: "set", mode: "auto" });
    assert.equal((await call(shell)).asked, false);
    const guarded = await call(hook);
    assert.equal(guarded.asked, true);
    assert.match(guarded.reason, /is a protected path/);
    assert.doesNotMatch(JSON.stringify(bodies), /Plan mode is on/);

    await c.ask({ type: "set", mode: "plan" });
    for (const tool of [write, shell, hook]) {
      const { asked, result } = await call(tool);
      assert.deepEqual([asked, result.isError, result.output], [false, true, "plan mode: propose the change instead"]);
    }
    assert.match(JSON.stringify(bodies.at(-1).messages), /Plan mode is on/);
    await c.close();
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")), { mode: "auto" });
  });

  test("modes: after --yolo, a mode that is set protects the protected paths again (#258)", async () => {
    const cwd = tmp();
    const paths = [".git/one", ".git/two", ".git/three"];
    let tool;
    api.reply = () => {
      const t = tool;
      tool = undefined;
      return t ? { tool: t } : { text: "done" };
    };
    const c = await client(["-C", cwd, "--yolo"]);
    const write = async (i) => {
      tool = { id: `t${i}`, name: "write", input: { path: paths[i], content: "x" } };
      c.send({ type: "prompt", content: "go" });
      const first = await c.event("approval_request", "tool_result");
      if (first.type === "approval_request") c.send({ type: "approve", id: first.id, allow: false });
      await c.event("done");
      return [first.type, fs.existsSync(path.join(cwd, paths[i]))];
    };
    assert.deepEqual(await write(0), ["tool_result", true]);
    await c.ask({ type: "set", mode: "plan" });
    assert.deepEqual(await write(1), ["tool_result", false]);
    await c.ask({ type: "set", mode: "auto" });
    assert.deepEqual(await write(2), ["approval_request", false]);
    await c.close();
  });

  test("modes: a change during a task counts for the call that waits and those after it; yolo is not offered", async () => {
    const cwd = tmp();
    const write = (id) => ({ tool: { id, name: "write", input: { path: `${id}.txt`, content: id } } });
    let n = 0;
    api.reply = () => [write("t1"), write("t2"), { text: "done" }][n++];
    const c = await client(["-C", cwd]);
    c.send({ type: "prompt", content: "go" });
    await c.event("approval_request");
    assert.equal((await c.ask({ type: "set", mode: "yolo" })).message, "mode is one of ask, accept-edits, plan, auto");
    assert.equal((await c.ask({ type: "set", mode: "auto", effort: "low" })).message, "busy");
    assert.equal((await c.ask({ type: "state" })).mode, "ask", "a refused set changes nothing");
    assert.equal((await c.ask({ type: "set", mode: "accept-edits" })).running, true);
    await c.event("done");
    assert.equal(c.seen.filter((l) => l.event?.type === "approval_request").length, 1);
    assert.deepEqual([fs.existsSync(path.join(cwd, "t1.txt")), fs.existsSync(path.join(cwd, "t2.txt"))], [true, true]);
    await c.close();
  });

  test("modes: a call that waits is run, refused, or still asked by the mode that is set, a sub-agent's too", async () => {
    const cwd = tmp();
    const c = await client(["-C", cwd]);
    /** A task whose call asks in `ask` mode; then the mode is set. */
    const wait = async (mode, tool, sub) => {
      await c.ask({ type: "set", mode: "ask" });
      const replies = [
        ...(sub ? [{ tool: { id: "s1", name: "agent", input: { agent: "general", task: "x" } } }] : []),
        { tool: { id: "t1", ...tool } },
      ];
      api.reply = () => replies.shift() ?? { text: "ok" };
      c.send({ type: "prompt", content: "go" });
      await c.event("approval_request");
      await c.ask({ type: "set", mode });
    };
    const ended = () => c.until((l) => l.agent === "agent" && l.event?.type === "done");
    const result = () => c.seen.findLast((l) => l.event?.type === "tool_result" && l.event.id === "t1").event;
    const write = (file) => ({ name: "write", input: { path: file, content: "x" } });

    await wait("accept-edits", write("sub.txt"), true);
    await ended();
    assert.equal(fs.existsSync(path.join(cwd, "sub.txt")), true);
    await wait("plan", write("no.txt"));
    await ended();
    assert.deepEqual([result().isError, result().output], [true, "plan mode: propose the change instead"]);
    // Both still ask: only this answer ends the task.
    for (const [mode, tool] of [
      ["accept-edits", { name: "shell", input: { command: "echo hi" } }],
      ["auto", write(".git/hooks/pre-commit")],
    ]) {
      await wait(mode, tool);
      c.send({ type: "approve", id: "t1", allow: false, reason: `no in ${mode}` });
      await ended();
      assert.equal(result().output, `no in ${mode}`);
    }
    await c.close();
  });

  test("approve always: the request says what it covers, and what it covers is not asked again in this process", async () => {
    const c = await client(["-C", tmp()]);
    /** A task that makes this call: what its approval_request offers, and the mode after `answer`; undefined if it did not ask. */
    const call = async (tool, answer = { allow: false }) => {
      const replies = [{ tool: { id: "t1", ...tool } }];
      api.reply = () => replies.shift() ?? { text: "ok" };
      c.send({ type: "prompt", content: "go" });
      const { type, always } = await c.event("approval_request", "tool_result");
      if (type === "approval_request") c.send({ type: "approve", id: "t1", ...answer });
      await c.event("done");
      return type === "approval_request" ? { always, mode: (await c.ask({ type: "state" })).mode } : undefined;
    };
    const shell = (command) => ({ name: "shell", input: { command } });
    const write = (file) => ({ name: "write", input: { path: file, content: "x" } });
    const always = { allow: true, always: true };

    assert.deepEqual(await call(shell("echo hi"), always), { always: bash ? "echo" : "echo hi", mode: "ask" });
    assert.equal(await call(shell("echo hi there")), undefined);
    if (bash) assert.equal(await call(shell("echo hi; echo x 2>/dev/null")), undefined);
    assert.equal((await call(shell("echo hi > x"))).always, "echo hi > x");
    assert.equal((await call(shell("git -C dir status"))).always, "git -C dir status");
    // A hook's ask offers no "always", and one sent all the same makes no rule.
    assert.deepEqual(await call(write(".git/one"), always), { always: undefined, mode: "ask" });
    assert.deepEqual(await call(write("a.txt"), always), { always: "accept-edits", mode: "accept-edits" });
    assert.equal(await call(write("b.txt")), undefined);
    assert.notEqual(await call(write(".git/two")), undefined);
    assert.equal(c.seen.filter((l) => l.type === "state" && l.req === undefined).length, 0, "no reply without a req");
    const last = { tool: { id: "t2", ...shell("git --version") } };
    let n = 0;
    api.reply = () => (n++ ? { text: "ok" } : last);
    c.send({ type: "prompt", content: "go" });
    await c.event("approval_request");
    assert.equal((await c.ask({ type: "approve", id: "t2", ...always })).mode, "accept-edits");
    await c.event("done");
    await c.close();
  });

  test("approve always, and a mode that is set, count for swarm workers that wait", async () => {
    const cwd = tmp();
    const isLead = (b) => b.tools.some((t) => t.name === "stop");
    let command;
    api.reply = (b) => {
      const said = JSON.stringify(b.messages);
      if (!isLead(b)) return b.messages.length === 1 ? { tool: { id: "same", name: "shell", input: { command } } } : { text: "ok" };
      const next = ["a", "b"].find((name) => !said.includes(`Started ${name}`));
      return next ? { tool: { id: next, name: "agent", input: { name: next, task: "look" } } } : { text: "ok" };
    };
    for (const last of ["always", "mode"]) {
      command = `echo ${last}`;
      const c = await client(["-C", cwd, "--swarm"]);
      c.send({ type: "prompt", content: "go" });
      const asked = [await c.event("approval_request"), await c.event("approval_request")];
      const always = bash ? "echo" : command;
      assert.deepEqual(asked.map((e) => [e.id, e.always]).sort(), [
        ["a:same", always],
        ["b:same", always],
      ]);
      // One message, and neither waits any more.
      c.send(last === "always" ? { type: "approve", id: asked[1].id, allow: true, always: true } : { type: "set", mode: "auto" });
      await c.until((l) => l.agent === "agent" && l.event?.type === "done");
      const ran = c.seen.filter((l) => l.event?.type === "tool_result" && l.event.id.endsWith(":same"));
      assert.deepEqual(
        ran.map((l) => l.event.isError),
        [false, false],
      );
      await c.close();
    }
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

  test("aside: answered while the task goes on, and nothing of it is kept", async () => {
    const bodies = [];
    api.reply = (body) => {
      bodies.push(body);
      const last = JSON.stringify(body.messages.at(-1));
      return last.includes("side question")
        ? { text: "in a.ts" }
        : toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "x" } })(body);
    };
    const c = await client(["-C", tmp()]);
    assert.equal((await c.ask({ type: "aside" })).message, 'aside needs a non-empty string "content"');
    c.send({ type: "prompt", content: "go" });
    await c.event("approval_request");
    assert.deepEqual(await c.ask({ type: "aside", content: "where is it?" }), { type: "aside", text: "in a.ts", tools: [], req: 2 });
    c.send({ type: "approve", id: "t1", allow: false });
    await c.event("done");
    assert.ok(!JSON.stringify(bodies.at(-1).messages).includes("where is it?"));
    assert.equal((await c.ask({ type: "aside", content: "and now?", steer: true })).message, "nothing is running");
    await c.close();
  });

  test("aside with steer: answered at once, then the task gets the message with what was said, also after a failed answer", async () => {
    let fail = false;
    const bodies = [];
    api.reply = (body) => {
      bodies.push(body);
      const last = JSON.stringify(body.messages.at(-1));
      if (last.includes("quick first reply")) return fail ? { status: 400, error: "no" } : { text: "On it." };
      return toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "x" } })(body);
    };
    for (fail of [false, true]) {
      const c = await client(["-C", tmp()]);
      c.send({ type: "prompt", content: "go" });
      await c.event("approval_request");
      const reply = await c.ask({ type: "aside", content: "rename it too", steer: true });
      assert.equal(reply.type, fail ? "error" : "aside");
      c.send({ type: "approve", id: "t1", allow: false });
      await c.event("done");
      const sent = JSON.stringify(bodies.at(-1).messages);
      assert.ok(sent.includes("rename it too"));
      assert.equal(sent.includes("You already replied") && sent.includes("On it."), !fail);
      await c.close();
    }
  });

  test("pictures go to the model before the text, and bad ones are refused", async () => {
    const bodies = [];
    api.reply = (body) => {
      bodies.push(body);
      return { text: "seen" };
    };
    const c = await client(["-C", tmp()]);
    await c.run("what is it?", { images: [{ media_type: "image/png", data }] });
    const picture = { type: "image", source: { type: "base64", media_type: "image/png", data } };
    assert.deepEqual(c.seen.find((l) => l.event?.type === "user").event.content, [picture, { type: "text", text: "what is it?" }]);
    assert.ok(JSON.stringify(bodies[0]).includes(data));
    for (const images of ["x", [{}], [{ media_type: "image/svg+xml", data }], [{ media_type: "image/png", data: "no base64!" }]]) {
      const r = await c.ask({ type: "prompt", content: "again", images });
      assert.equal(r.type, "error");
    }
    assert.equal(bodies.length, 1);
    await c.run("", { images: [{ media_type: "image/png", data }] });
    assert.deepEqual(c.seen.findLast((l) => l.event?.type === "user").event.content, [picture]);
    await c.close();
  });

  test("set swarm: on, the agent leads workers, each start with its role; off, it is told so and has its own tools again", async () => {
    const bodies = [];
    const isLead = (b) => b.tools.some((t) => t.name === "stop");
    api.reply = (b) => {
      bodies.push(b);
      return isLead(b) && !JSON.stringify(b.messages).includes("Started w")
        ? { tool: { id: "l1", name: "agent", input: { name: "w", task: "look", role: "explore" } } }
        : { text: "ok" };
    };
    const told = (what) => JSON.stringify(bodies.at(-1).messages).split(what).length - 1;
    const [ON, OFF] = ["The user turned on swarm mode.", "Swarm mode is off now"];
    const c = await client(["-C", tmp()]);
    // Turned on and off before a task, it leaves no word of it.
    assert.equal((await c.ask({ type: "set", swarm: true })).swarm, true);
    assert.equal((await c.ask({ type: "set", swarm: false })).swarm, false);
    await c.run("alone");
    assert.deepEqual([told(ON), told(OFF)], [0, 0]);

    assert.equal((await c.ask({ type: "set", swarm: true })).swarm, true);
    assert.equal((await c.ask({ type: "set", swarm: true })).swarm, true);
    c.send({ type: "prompt", content: "go" });
    assert.deepEqual(await c.event("subagent_start"), { type: "subagent_start", path: "agent/w", depth: 1, role: "explore" });
    assert.equal((await c.ask({ type: "set", swarm: false })).message, "busy");
    await c.until((l) => l.agent === "agent" && l.event?.type === "done");
    assert.equal((await c.ask({ type: "state" })).swarm, true);
    assert.equal(told(ON), 1);

    assert.equal((await c.ask({ type: "set", swarm: false })).swarm, false);
    await c.run("alone again");
    assert.ok(!isLead(bodies.at(-1)));
    assert.equal(told(OFF), 1);
    assert.equal((await c.ask({ type: "set", swarm: "yes" })).message, '"swarm" is true or false');
    await c.close();

    const worker = await client(["-C", tmp(), "--worker"]);
    assert.equal((await worker.ask({ type: "set", swarm: true })).message, "this session has no swarm mode");
    await worker.close();
  });

  test("set swarm: off is said also when the word that it is on still waited (#266)", async () => {
    let last;
    api.reply = (body) => ((last = JSON.stringify(body.messages)), { text: "ok" });
    // No folder is made before a worker needs one, so a missing temporary directory does not stop `set` halfway.
    const none = path.join(tmp(), "none");
    const c = await client(["-C", tmp()], { TMPDIR: none, TEMP: none, TMP: none });
    const { swarm, mode } = await c.ask({ type: "set", swarm: true, mode: "plan" });
    assert.deepEqual([swarm, mode], [true, "plan"]);
    c.send({ type: "prompt", content: "/skill:none" });
    await c.until((l) => l.type === "error" && /no skill named none/.test(l.message));
    assert.equal((await c.ask({ type: "set", swarm: false })).swarm, false);
    await c.run("go");
    assert.ok(last.indexOf("The user turned on swarm mode.") < last.indexOf("Swarm mode is off now"), last);
    await c.close();
  });

  test("steer_worker and stop_worker: the user steps in with one worker, and the lead is told who stopped it", async () => {
    const seen = [];
    const isLead = (b) => b.tools.some((t) => t.name === "stop");
    api.reply = (b) => {
      const said = JSON.stringify(b.messages);
      seen.push(said);
      if (isLead(b)) return said.includes("Started w") ? { text: "ok" } : { tool: { id: "l1", name: "agent", input: { name: "w", task: "look" } } };
      // The worker asks to write until it has the user's message, and then once more.
      return { tool: { id: `t${b.messages.length}`, name: "write", input: { path: "x.txt", content: "x" } } };
    };
    const c = await client(["-C", tmp()]);
    assert.equal((await c.ask({ type: "stop_worker", name: "w" })).message, "swarm mode is off");
    await c.ask({ type: "set", swarm: true });
    c.send({ type: "prompt", content: "go" });
    const first = await c.event("approval_request");
    assert.match((await c.ask({ type: "steer_worker", name: "x", content: "hi" })).message, /No worker named x\. Workers: w/);
    const { type, name, role, state, doing } = await c.ask({ type: "steer_worker", name: "w", content: "only the docs" });
    assert.deepEqual({ type, name, role, state, doing }, { type: "worker", name: "w", role: "general", state: "working", doing: "write" });
    c.send({ type: "approve", id: first.id, allow: false });
    await c.event("approval_request");
    assert.match(seen.at(-1), /only the docs/);
    assert.equal((await c.ask({ type: "stop_worker", name: "w" })).state, "stopped");
    if (!c.seen.some((l) => l.agent === "agent" && l.event?.type === "done")) await c.until((l) => l.agent === "agent" && l.event?.type === "done");
    assert.match(seen.at(-1), /Worker w was stopped by the user/);
    assert.match((await c.ask({ type: "steer_worker", name: "w", content: "go on" })).message, /w is not working/);
    await c.close();
  });

  test("pictures go along with steer and aside (#265)", async () => {
    const bodies = [];
    api.reply = (body) => {
      bodies.push(body);
      if (JSON.stringify(body.messages.at(-1)).includes("side question")) return { text: "a cat" };
      if (JSON.stringify(body.messages.at(-1)).includes("quick first reply")) return { status: 400, error: "no" };
      return toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "x" } })(body);
    };
    const c = await client(["-C", tmp()]);
    c.send({ type: "prompt", content: "go" });
    await c.event("approval_request");
    const picture = { type: "image", source: { type: "base64", media_type: "image/png", data } };
    const images = [{ media_type: "image/png", data }];
    assert.equal((await c.ask({ type: "aside", content: "what is it?", images })).text, "a cat");
    assert.deepEqual(
      bodies
        .at(-1)
        .messages.at(-1)
        .content.find((b) => b.type === "image")?.source,
      picture.source,
    );
    assert.equal((await c.ask({ type: "aside", content: "", images, steer: true })).steered, true);
    c.send({ type: "steer", content: "and this", images });
    c.send({ type: "approve", id: "t1", allow: false });
    await c.event("done");
    assert.deepEqual(
      c.seen.filter((l) => l.event?.type === "user" && l.event.steer).map((l) => l.event.content),
      [[picture], [picture, { type: "text", text: "and this" }]],
    );
    await c.close();
  });

  test("--checklist: the model gets the tool, no approval is asked, and other modes do without", async () => {
    const steps = [
      { text: "look", status: "done" },
      { text: "fix", status: "active" },
    ];
    const bodies = [];
    api.reply = (body) => {
      bodies.push(body);
      return toolThenDone({ id: "t1", name: "checklist", input: { steps } })(body);
    };
    const c = await client(["-C", tmp(), "--checklist"]);
    assert.ok(c.ready.tools.includes("checklist"));
    await c.run("go");
    assert.deepEqual(c.seen.find((l) => l.event?.type === "tool_call").event.input, { steps });
    assert.equal(c.seen.find((l) => l.event?.type === "tool_result").event.output, "Shown. 1 of 2 left.");
    assert.ok(!c.seen.some((l) => l.event?.type === "approval_request"));
    await c.close();
    const plain = await client(["-C", tmp()]);
    assert.ok(!plain.ready.tools.includes("checklist"));
    await plain.close();
    const p = start(["--checklist", "go"]);
    assert.equal(await p.exited, 2);
    assert.match(p.stderr(), /--checklist needs --rpc/);
  });

  test("--checklist: a sub-agent does not get the tool (#263)", async () => {
    const bodies = [];
    api.reply = (body) => {
      bodies.push(body);
      const input = { agent: "general", task: "look around" }; // it takes the tools of its caller
      return bodies.length === 1 ? { tool: { id: "t1", name: "agent", input } } : { text: "done" };
    };
    const c = await client(["-C", tmp(), "--checklist"]);
    await c.run("go");
    const [lead, sub] = bodies.map((b) => b.tools.map((t) => t.name));
    assert.ok(lead.includes("checklist") && lead.includes("agent"));
    assert.ok(sub.includes("read") && !sub.includes("agent") && !sub.includes("checklist"));
    await c.close();
  });

  test("aside with steer: an answer that comes late starts a task, but not after a stop or in another conversation (#262)", async () => {
    const [asked, tasks] = [[], []];
    let held;
    api.reply = (body) => {
      const last = JSON.stringify(body.messages.at(-1));
      if (last.includes("quick first reply")) return (asked.shift()(), new Promise((r) => (held = () => r({ text: "On it." }))));
      tasks.push(last);
      return body.messages.length === 1 ? { tool: { id: "t1", name: "write", input: { path: "x.txt", content: "x" } } } : { text: "done" };
    };
    /** Sends the message while a task waits for an approval, then `end`s the task; the answer comes after that. */
    const late = async (end) => {
      const c = await client(["-C", tmp()]);
      c.send({ type: "prompt", content: "go" });
      await c.event("approval_request");
      const sent = new Promise((r) => asked.push(r));
      c.send({ type: "aside", content: "rename it too", steer: true, req: "late" });
      await sent;
      await end(c);
      held();
      const reply = c.seen.find((l) => l.req === "late") ?? (await c.until((l) => l.req === "late"));
      return { c, steered: reply.steered };
    };
    const finish = async (c) => (c.send({ type: "approve", id: "t1", allow: false }), await c.event("done"));

    const first = await late(finish);
    assert.equal(first.steered, true);
    await first.c.event("done");
    assert.match(tasks.at(-1), /rename it too/);
    await first.c.close();

    tasks.length = 0;
    const stop = async (c) => (c.send({ type: "interrupt" }), await c.event("done"));
    const leave = async (c) => (await finish(c), await c.ask({ type: "reset" }));
    for (const end of [stop, leave]) {
      const { c, steered } = await late(end);
      assert.equal(steered, false);
      assert.equal((await c.ask({ type: "state" })).running, false);
      await c.close();
    }
    assert.doesNotMatch(tasks.join(), /rename it too/);
  });

  test("aside with steer: two messages reach the task in the order they were sent (#262)", async () => {
    const held = {};
    const asked = {};
    const both = Promise.all(["one", "two"].map((n) => new Promise((r) => (asked[n] = r))));
    let sent;
    api.reply = (body) => {
      const last = JSON.stringify(body.messages.at(-1));
      if (last.includes("quick first reply")) {
        const n = last.includes("message one") ? "one" : "two";
        return new Promise((r) => ((held[n] = () => r({ text: `re ${n}` })), asked[n]()));
      }
      sent = JSON.stringify(body.messages);
      return toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "x" } })(body);
    };
    const c = await client(["-C", tmp()]);
    c.send({ type: "prompt", content: "go" });
    await c.event("approval_request");
    for (const n of ["one", "two"]) c.send({ type: "aside", content: `message ${n}`, steer: true, req: n });
    await both;
    held.two();
    held.one();
    await c.until((l) => l.req === "two");
    c.send({ type: "approve", id: "t1", allow: false });
    await c.event("done");
    assert.ok(sent.indexOf("message one") > 0 && sent.indexOf("message one") < sent.indexOf("message two"));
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

describe("--rpc: setting up a provider", () => {
  const KEY = "typed-secret-0123456789";
  /** A machine with no credentials at all, and its files in `home`. */
  const bare = (home = tmp()) => ({
    home,
    env: {
      PURE_HOME: home,
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_AUTH_TOKEN: "",
      ANTHROPIC_BASE_URL: "",
      ANTHROPIC_CONFIG_DIR: home,
      ANTHROPIC_PROFILE: "",
    },
  });
  const read = (home, name) => (fs.existsSync(path.join(home, name)) ? JSON.parse(fs.readFileSync(path.join(home, name), "utf8")) : undefined);

  test("with no credentials it starts, says so, and takes a key for this session only", async () => {
    const { home, env } = bare();
    api.reply = () => ({ text: "hello" });
    api.models = [{ id: "claude-a" }];
    const c = await client(["-C", tmp()], { ...env, ANTHROPIC_BASE_URL: baseURL });
    assert.deepEqual([c.ready.needsSetup, c.ready.provider, c.ready.model], [true, null, null]);
    const state = await c.ask({ type: "state" });
    assert.deepEqual([state.provider, state.model], [null, null]);
    assert.deepEqual((await c.ask({ type: "sessions" })).sessions, []);
    assert.equal((await c.ask({ type: "prompt", content: "hi" })).message, "no provider is set up");
    assert.deepEqual((await c.ask({ type: "providers" })).providers, [
      { name: "openai", configured: false, baseURLSet: false },
      { name: "anthropic", configured: false, baseURLSet: true },
    ]);
    const set = await c.ask({ type: "setup", provider: "anthropic", key: ` ${KEY}\n`, model: "claude-a", save: false });
    assert.deepEqual([set.type, set.provider, set.model], ["state", "anthropic", "claude-a"]);
    assert.deepEqual((await c.ask({ type: "models" })).models, [{ provider: "anthropic", id: "claude-a" }]);
    assert.equal((await c.run("hi")).result, "hello");
    await c.close();
    assert.deepEqual([read(home, "credentials.json"), read(home, "config.json")], [undefined, undefined]);
    assert.doesNotMatch(c.output(), new RegExp(KEY));
  });

  test("a new endpoint: its models can be listed before one is chosen, and saved it is there at the next start", async () => {
    const { home, env } = bare();
    const stub = await stubServer(() => ({ body: { data: [{ id: "m1" }, { id: "m2" }] } }));
    try {
      // Another provider's list is at hand from an earlier run: the new one's must not be missing for that.
      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ providers: { local: { api: "chat", baseURL: `${stub.url}/local` } } }));
      const first = await client(["-C", tmp()], env);
      await first.ask({ type: "models" });
      await first.close();

      const c = await client(["-C", tmp()], env);
      const relay = { type: "setup", provider: "relay", api: "chat", baseURL: stub.url, key: KEY, save: true };
      assert.equal((await c.ask(relay)).provider, null, "no model yet, so it is not in use");
      const { models } = await c.ask({ type: "models" });
      assert.deepEqual(
        models.filter((m) => m.provider === "relay").map((m) => m.id),
        ["m1", "m2"],
      );
      assert.equal(stub.requests.at(-1).headers.authorization, `Bearer ${KEY}`);
      const set = await c.ask({ type: "setup", provider: "relay", model: "m2", save: true });
      assert.deepEqual([set.provider, set.model], ["relay", "m2"], "the key it has is kept");
      await c.close();
      assert.deepEqual(read(home, "credentials.json"), { RELAY_API_KEY: KEY });
      const config = read(home, "config.json");
      assert.deepEqual([config.provider, config.model], ["relay", "m2"]);
      assert.deepEqual(config.providers.relay, { api: "chat", baseURL: stub.url, keyEnv: "RELAY_API_KEY", model: "m2" });

      const next = await client(["-C", tmp()], env);
      assert.deepEqual([next.ready.provider, next.ready.model, "needsSetup" in next.ready], ["relay", "m2", false]);
      const { providers } = await next.ask({ type: "providers" });
      assert.deepEqual(providers.at(-1), { name: "relay", configured: true, baseURLSet: true });
      await next.close();
      for (const run of [first, c, next]) {
        assert.doesNotMatch(run.output(), new RegExp(KEY));
        assert.ok(!run.output().includes(stub.url), "nor the address");
      }
    } finally {
      await stub.close();
    }
  });

  test("Anthropic credentials that are no key count: a token, or a header in ANTHROPIC_CUSTOM_HEADERS", async () => {
    api.reply = () => ({ text: "hello" });
    const { env } = bare();
    for (const own of [{ ANTHROPIC_AUTH_TOKEN: KEY }, { ANTHROPIC_CUSTOM_HEADERS: `x-team: a\nAuthorization: Bearer ${KEY}` }]) {
      const c = await client(["-C", tmp()], { ...env, ANTHROPIC_BASE_URL: baseURL, ...own });
      assert.deepEqual([c.ready.provider, "needsSetup" in c.ready], ["anthropic", false]);
      assert.equal((await c.ask({ type: "providers" })).providers[1].configured, true);
      assert.equal((await c.run("hi")).result, "hello");
      assert.equal((await c.ask({ type: "setup", provider: "anthropic", model: "claude-a", save: false })).model, "claude-a", "without a key");
      await c.close();
      assert.doesNotMatch(c.output(), new RegExp(KEY));
    }
  });

  test("setup anthropic: a key given for this process is written once it is saved", async () => {
    const { home, env } = bare();
    const c = await client(["-C", tmp()], env);
    const setup = { type: "setup", provider: "anthropic", model: "claude-a" };
    await c.ask({ ...setup, key: KEY, save: false });
    assert.equal(read(home, "credentials.json"), undefined);
    assert.equal((await c.ask({ ...setup, save: true })).type, "state");
    await c.close();
    assert.deepEqual(read(home, "credentials.json"), { ANTHROPIC_API_KEY: KEY });
    const next = await client(["-C", tmp()], env);
    assert.deepEqual([next.ready.provider, "needsSetup" in next.ready], ["anthropic", false]);
    await next.close();
    assert.doesNotMatch(c.output() + next.output(), new RegExp(KEY));
  });

  test("a default that cannot be saved is an error, for an official API too", async () => {
    const { home, env } = bare();
    fs.mkdirSync(path.join(home, "config.json")); // a folder: it can't be written
    const c = await client(["-C", tmp()], env);
    const { type, message } = await c.ask({ type: "setup", provider: "anthropic", key: KEY, model: "claude-a", save: true });
    assert.equal(type, "error");
    assert.match(message, /anthropic is in use, but not saved as the default: cannot save .*config\.json/);
    assert.equal((await c.ask({ type: "state" })).model, "claude-a");
    await c.close();
    assert.doesNotMatch(c.output(), new RegExp(KEY));
  });

  test("models: only the current provider, and one set up in this process, are waited for", async (t) => {
    const { home, env } = bare();
    const stub = await stubServer((req) => (req.url.startsWith("/v1/silent") ? new Promise(() => {}) : { body: { data: [{ id: "m1" }] } }));
    t.after(() => stub.close());
    const silent = { api: "chat", baseURL: `${stub.url}/silent` };
    fs.writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({ provider: "local", providers: { local: { api: "chat", baseURL: stub.url, model: "m1" }, silent } }),
    );
    const first = await client(["-C", tmp()], env);
    await first.ask({ type: "models" });
    await first.close();
    const c = await client(["-C", tmp()], env); // now with a cached list for local
    const asked = Date.now();
    assert.deepEqual(
      (await c.ask({ type: "models" })).models.map((m) => m.id),
      ["m1"],
    );
    assert.ok(Date.now() - asked < 10_000, "less than the 15 s that a list may take");
    await c.close();
  });

  test("a new default model does not write back an address that another pure has changed", async () => {
    const { home, env } = bare();
    const relay = (letter) => ({ api: "chat", baseURL: `https://${letter}.example/v1`, keyEnv: "RELAY_API_KEY", model: "m1" });
    const write = (letter, key) => {
      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ providers: { relay: relay(letter) } }));
      fs.writeFileSync(path.join(home, "credentials.json"), JSON.stringify({ RELAY_API_KEY: key }));
    };
    write("a", KEY);
    const c = await client(["-C", tmp()], env);
    write("b", "another-secret");
    assert.equal((await c.ask({ type: "setup", provider: "relay", model: "m2", save: true })).model, "m2");
    await c.close();
    assert.deepEqual(read(home, "config.json").providers.relay, { ...relay("b"), model: "m2" });
    assert.deepEqual(read(home, "credentials.json"), { RELAY_API_KEY: "another-secret" });
  });

  test("openai: a key goes to no address it was not given for, and null means the official API", async (t) => {
    const { home, env } = bare();
    const stub = await stubServer(() => ({ body: { data: [{ id: "gpt-x" }] } }));
    t.after(() => stub.close());
    const relay = { type: "setup", provider: "openai", key: KEY, baseURL: stub.url, model: "gpt-x", save: true };
    const first = await client(["-C", tmp()], env);
    const set = await first.ask(relay);
    assert.deepEqual([set.type, set.provider, set.model], ["state", "openai", "gpt-x"]);
    await first.close();
    assert.deepEqual(read(home, "credentials.json"), { OPENAI_API_KEY: KEY, OPENAI_BASE_URL: stub.url });

    const c = await client(["-C", tmp()], env);
    assert.deepEqual([c.ready.provider, c.ready.model], ["openai", "gpt-x"]);
    const official = { type: "setup", provider: "openai", key: "official-secret-987", model: "gpt-x", save: true };
    assert.match((await c.ask(official)).message, /openai has a base URL: .* "baseURL", or null for the official API/);
    assert.match((await c.ask({ ...official, key: undefined, baseURL: null })).message, /a new "baseURL" needs its "key"/);
    assert.match((await c.ask({ ...official, key: undefined, baseURL: "https://b.example/v1" })).message, /a new "baseURL" needs its "key"/);
    assert.deepEqual(read(home, "credentials.json"), { OPENAI_API_KEY: KEY, OPENAI_BASE_URL: stub.url }, "refused: nothing changed");
    assert.equal((await c.ask({ ...official, baseURL: null })).type, "state");
    assert.deepEqual((await c.ask({ type: "providers" })).providers[0], { name: "openai", configured: true, baseURLSet: false });
    await c.close();
    assert.deepEqual(read(home, "credentials.json"), { OPENAI_API_KEY: "official-secret-987" });
    assert.ok(!stub.requests.some((r) => r.headers.authorization?.includes("official")), "the relay never got the official key");
    for (const run of [first, c]) assert.doesNotMatch(run.output(), new RegExp(`${KEY}|official-secret`));
  });

  test("a setup that cannot be is refused with the reason, never the key, and changes nothing", async () => {
    const { home, env } = bare();
    const relay = { api: "chat", baseURL: "https://a.example/v1", keyEnv: "RELAY_API_KEY", model: "m" };
    const config = { providers: { relay, unset: { ...relay, keyEnv: "UNSET_API_KEY" } } };
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(config));
    const c = await client(["-C", tmp()], { ...env, RELAY_API_KEY: "from-the-shell" });
    const fresh = { provider: "mine", api: "chat", baseURL: "https://b.example/v1", model: "m" };
    for (const [msg, why] of [
      [{ provider: undefined }, /non-empty string "provider"/],
      [{ provider: "openai", save: "yes" }, /true or false as "save"/],
      [{ provider: "openai", key: 5 }, /string "key"/],
      [{ provider: "openai", key: `${KEY}\u0001` }, /characters that no API key has/],
      [{ provider: "openai", key: "" }, /openai needs a "key"/],
      [{ provider: "unset", key: "" }, /unset needs a "key"/],
      [{ provider: "openai", api: "chat" }, /openai has its own API/],
      [{ provider: "anthropic", baseURL: "https://b.example" }, /anthropic takes no "baseURL"/],
      [{ provider: "relay", baseURL: null }, /null is for openai/],
      [{ provider: "mine" }, /a new one needs "api" and "baseURL"/],
      [{ ...fresh, api: "soap" }, /"api" is one of chat, responses, anthropic/],
      [{ ...fresh, baseURL: "ftp://b.example" }, /http:\/\/ or https:\/\//],
      [{ ...fresh, baseURL: "https://[" }, /http:\/\/ or https:\/\//],
      [{ ...fresh, provider: "my relay" }, /letters, digits/],
      [{ ...fresh, provider: "OpenAI" }, /taken by a built-in provider/],
      [{ ...fresh, provider: "Relay" }, /"relay" exists/],
      [{ ...fresh, model: "a b" }, /no spaces/],
      [{ provider: "relay", api: "responses" }, /has another API/],
      [{ provider: "relay", key: undefined, baseURL: "https://b.example/v1" }, /a new "baseURL" needs its "key"/],
    ]) {
      const { type, message } = await c.ask({ type: "setup", key: KEY, save: true, ...msg });
      assert.equal(type, "error", JSON.stringify(msg));
      assert.match(message, why);
    }
    assert.equal((await c.ask({ type: "state" })).provider, null);
    await c.close();
    assert.doesNotMatch(c.output(), new RegExp(`${KEY}|from-the-shell|a\\.example`));
    assert.deepEqual([read(home, "config.json"), read(home, "credentials.json")], [config, undefined]);
  });

  test("setup waits for the task to end; providers is answered during it", async () => {
    api.reply = toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "x" } });
    const c = await client(["-C", tmp()]);
    assert.equal("needsSetup" in c.ready, false);
    c.send({ type: "prompt", content: "go" });
    await c.event("approval_request");
    assert.equal((await c.ask({ type: "setup", provider: "openai", key: KEY, save: false })).message, "busy");
    assert.deepEqual((await c.ask({ type: "providers" })).providers[1], { name: "anthropic", configured: true, baseURLSet: true });
    c.send({ type: "approve", id: "t1", allow: false });
    await c.event("done");
    await c.close();
    assert.doesNotMatch(c.output(), new RegExp(KEY));
  });
});
