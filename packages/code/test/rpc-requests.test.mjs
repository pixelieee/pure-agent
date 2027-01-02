// The requests of `pure --rpc` (modes/rpc-requests.ts): state, set, models, and `req`. Those about sessions are in
// rpc-sessions.test.mjs, those about workers in rpc-workers.test.mjs; setup and providers in rpc-setup.test.mjs; aside,
// pictures and the checklist in rpc-messages.test.mjs. Each test starts a pure of its own, and the time limit counts for a
// whole file, so keep them apart.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { stubServer } from "../../../test/helpers.mjs";
import { api, client, tmp } from "./cli-harness.mjs";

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
      [{ model: "openai/gpt-x", effort: "high" }, /^the openai provider can't be used: OPENAI_API_KEY is not set$/],
    ])
      assert.match((await c.ask({ type: "set", ...msg })).message, why);
    const after = await c.ask({ type: "state" });
    assert.deepEqual([after.model, after.effort], ["claude-b", "medium"], "a refused set changes nothing");
    await c.close();
    assert.equal(fs.existsSync(path.join(home, "config.json")), false);
  });

  test("set: a model whose prefix is no provider does not go to an official API, nor one of a bad entry to another provider", async () => {
    const home = tmp();
    const own = { api: "chat", baseURL: "http://127.0.0.1:1/v1", model: "m" };
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ providers: { local: own, corp: { ...own, api: "odd" } } }));
    const c = await client(["-C", tmp(), "-m", "claude-a"], { PURE_HOME: home, ANTHROPIC_BASE_URL: "" });
    const set = async (model) => {
      const line = await c.ask({ type: "set", model });
      return line.message ?? `${line.provider}/${line.model}`;
    };
    assert.match(await set("gone/m"), /^"gone" is no provider that is set up \(anthropic, openai, openai-compatible, local\)$/);
    assert.equal(await set("local/m"), "local/m");
    assert.equal(await set("vendor/m"), "local/vendor/m", "an id with a slash");
    assert.equal(await set("corp/m"), 'the provider "corp" in config.json can\'t be used: bad value for "api"');
    assert.equal((await c.ask({ type: "state" })).model, "vendor/m");
    await c.close();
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
    const log = path.join(home, "s.jsonl");
    // The log names a hook that failed, also one that was stopped after the 1.5 s it has: a slow start changes nothing here.
    const command = [process.execPath, "-e", "process.exit(1)"];
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ hooks: { SessionEnd: [{ hooks: [{ type: "command", command }] }] } }));
    const c = await client(["-C", tmp(), "--session", log], { PURE_HOME: home, PURE_HOOK_DEPTH: "", ANTHROPIC_BASE_URL: stub.url });
    c.send({ type: "prompt", content: "go" }); // SessionEnd is for a conversation that began
    await c.event("failure");
    c.send({ type: "models" });
    await request;
    await c.close();
    const last = JSON.parse(fs.readFileSync(log, "utf8").trim().split("\n").at(-1));
    assert.equal(last.event, "SessionEnd");
    assert.match(last.failed, /^(exited with|timed out)/, "the hook's program was started");
    // pure gives up on the list after 15 s and replies: had the exit waited for it, the reply would be there.
    await assert.rejects(
      c.until((l) => l.type === "models"),
      /pure ended before the line/,
    );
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
      if (first.type === "approval_request") c.send({ type: "approve", id: first.id, allow: false });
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
    const reads = await call({ name: "shell", input: { command: "cat a.txt" } });
    const runs = process.platform !== "win32"; // a command that only reads
    assert.deepEqual([reads.asked, reads.result.isError], [false, !runs]);
    for (const tool of [write, { name: "shell", input: { command: "mkdir b" } }, hook]) {
      const { asked, result } = await call(tool);
      assert.deepEqual([asked, result.isError], [false, true]);
      assert.match(result.output, /^plan mode: propose the change instead/);
    }
    const note = runs ? /Plan mode is on: .* except those that only read files/ : /Edits and commands are denied until/;
    assert.match(JSON.stringify(bodies.at(-1).messages), note);
    await c.close();
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8")), { mode: "auto" });
  });

  test("plan mode with a hook for `read` but not for `shell`: no command runs, and the model is told so", async () => {
    const [home, cwd] = [tmp(), tmp()];
    const hooks = { PreToolUse: [{ matcher: "Read", hooks: [{ type: "command", command: ["node", "--version"] }] }] };
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ hooks }));
    const bodies = [];
    api.reply = (body) => (
      bodies.push(body), bodies.length === 1 ? { tool: { id: "t1", name: "shell", input: { command: "ls" } } } : { text: "done" }
    );
    const c = await client(["-C", cwd], { PURE_HOME: home });
    await c.ask({ type: "set", mode: "plan" });
    c.send({ type: "prompt", content: "go" });
    const { isError, output } = await c.event("tool_result");
    assert.deepEqual([isError, output], [true, "plan mode: propose the change instead"]);
    await c.event("done");
    const sent = JSON.stringify(bodies[0].messages);
    assert.match(sent, /Edits and commands are denied until the user leaves plan mode/);
    assert.doesNotMatch(sent, /only read files/);
    await c.close();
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
});
