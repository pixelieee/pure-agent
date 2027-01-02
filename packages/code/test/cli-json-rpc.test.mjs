import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { SessionStore } from "../dist/session/store.js";
import { api, client, jsonRun, start, tmp, toolThenDone } from "./cli-harness.mjs";
import { runPure } from "./start-pure.mjs";

describe("cli: --json and --rpc", () => {
  test("--rpc: ready, then errors for bad input, and it keeps going", () => {
    const input =
      ['{"type":"bogus"}', "not json", "null", "[1]", '{"type":"prompt"}', '{"type":"interrupt"}', '{"type":"approve","id":1}'].join("\n") + "\n";
    const r = runPure(["--rpc", "-C", tmp()], { input });
    assert.equal(r.status, 0, r.stderr);
    const lines = r.stdout
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.equal(lines[0].type, "ready");
    assert.deepEqual(
      lines.slice(1).map((l) => l.message),
      [
        "unknown type: bogus",
        "invalid JSON",
        "expected a JSON object",
        "expected a JSON object",
        'prompt needs a non-empty string "content"',
        "nothing is running",
        'approve needs a string "id"',
      ],
    );
  });

  test("--json: a call that another one follows is told of before the reply is whole, and the session does not keep that", async () => {
    const cwd = tmp();
    fs.writeFileSync(path.join(cwd, "a.txt"), "a");
    const tools = ["1", "2"].map((offset) => ({ id: `t${offset}`, name: "read", input: { path: "a.txt", offset: +offset } }));
    api.reply = (body) => (body.messages.length === 1 ? { tools } : { text: "done" });
    const run = await jsonRun(["-C", cwd, "look"]);
    assert.equal(run.code, 0, run.stderr);
    const events = run.output.map((line) => line.event ?? line);
    const at = (type) => events.findIndex((e) => e.type === type);
    assert.deepEqual(
      events.filter((e) => e.type === "call_written").map(({ index, name, input }) => ({ index, name, input })),
      [{ index: 0, name: "read", input: tools[0].input }],
    );
    const pieces = ["", ""];
    for (const e of events) if (e.type === "call_writing") pieces[e.index] += e.delta;
    assert.deepEqual(
      pieces.map((p) => JSON.parse(p)),
      tools.map((tool) => tool.input),
    );
    assert.ok(at("call_writing") < at("call_written"));
    assert.ok(at("call_written") < at("model_response"));
    const store = new SessionStore(process.env.PURE_HOME, cwd);
    assert.doesNotMatch(fs.readFileSync(store.file(store.list()[0].id), "utf8"), /call_writ/);
  });

  test('--rpc: only allow:true approves; the string "false" denies', async () => {
    const cwd = tmp();
    api.reply = toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "pwned" } });
    const p = start(["--rpc", "-C", cwd]);
    assert.equal((await p.next()).type, "ready");
    p.child.stdin.write('{"type":"prompt","content":"go"}\n');
    let ev;
    do ev = (await p.next()).event;
    while (ev?.type !== "approval_request");
    p.child.stdin.write(JSON.stringify({ type: "approve", id: ev.id, allow: "false" }) + "\n");
    do ev = (await p.next()).event;
    while (ev?.type !== "done");
    p.child.stdin.end();
    assert.equal(await p.exited, 0);
    assert.equal(fs.existsSync(path.join(cwd, "x.txt")), false);
  });

  test("--rpc: closing input while an approval is pending still ends the run and saves", async () => {
    const cwd = tmp();
    const session = path.join(cwd, "s.jsonl");
    api.reply = toolThenDone({ id: "t1", name: "shell", input: { command: "echo hi" } });
    const p = start(["--rpc", "-C", cwd, "--session", session]);
    await p.next();
    p.child.stdin.write('{"type":"prompt","content":"go"}\n');
    let ev;
    do ev = (await p.next()).event;
    while (ev?.type !== "approval_request");
    p.child.stdin.end();
    do ev = (await p.next()).event;
    while (ev?.type !== "done");
    assert.equal(ev.stopReason, "end_turn", "the pending call was denied and the run finished");
    assert.equal(await p.exited, 0);
    assert.match(fs.readFileSync(session, "utf8"), /closed its input/);
  });

  test("--rpc: ask_user sends a question_request; an answer comes back as the tool result", async () => {
    const cwd = tmp();
    const session = path.join(cwd, "s.jsonl");
    const questions = [{ question: "Which database?", header: "Database", options: [{ label: "Postgres" }, { label: "SQLite" }] }];
    const bodies = [];
    api.reply = (body) => (
      bodies.push(body), body.messages.length === 1 ? { tool: { id: "q1", name: "ask_user", input: { questions } } } : { text: "done" }
    );
    const p = start(["--rpc", "-C", cwd, "--session", session]);
    const ready = await p.next();
    assert.ok(ready.tools.includes("ask_user"));
    p.child.stdin.write('{"type":"prompt","content":"go"}\n');
    let ev;
    do ev = (await p.next()).event;
    while (ev?.type !== "question_request");
    assert.equal(ev.id, "q1");
    assert.deepEqual(ev.questions, questions);
    p.child.stdin.write('{"type":"answer","id":"q1","answers":[["SQLite"]]}\n');
    do ev = (await p.next()).event;
    while (ev?.type !== "done");
    // A second task: the question is left pending and stdin closes.
    p.child.stdin.write('{"type":"prompt","content":"again"}\n');
    api.reply = (body) => (
      bodies.push(body),
      body.messages.at(-1).role === "user" && JSON.stringify(body.messages.at(-1)).includes("again")
        ? { tool: { id: "q2", name: "ask_user", input: { questions } } }
        : { text: "done" }
    );
    do ev = (await p.next()).event;
    while (ev?.type !== "question_request");
    p.child.stdin.end();
    do ev = (await p.next()).event;
    while (ev?.type !== "done");
    assert.equal(await p.exited, 0);
    const log = fs.readFileSync(session, "utf8");
    assert.match(log, /The user answered:\\n\\"Which database\?\\" → SQLite/);
    assert.match(log, /The questions were dismissed: The client closed its input\. Decide yourself/);
    // The tool list is the same bytes in every request of the session; no headless notice in --rpc.
    const tools = new Set(bodies.map((b) => JSON.stringify(b.tools)));
    assert.equal(tools.size, 1);
    assert.doesNotMatch(JSON.stringify(bodies), /source=\\"headless\\"/);
  });

  test("--json: no ask_user, and one notice that nobody is watching", async () => {
    let body;
    api.reply = (b) => ((body = b), { text: "ok" });
    assert.equal(await start(["-j", "-C", tmp(), "hi"]).exited, 0);
    assert.ok(!body.tools.some((t) => t.name === "ask_user"));
    assert.equal(JSON.stringify(body.messages).match(/source=\\"headless\\"/g)?.length, 1);
    assert.match(JSON.stringify(body.messages), /Nobody is watching this run/);
    const p = start(["--rpc", "--tools", "read", "-C", tmp()]);
    assert.ok(!(await p.next()).tools.includes("ask_user"), "only with the default tool set");
    p.child.stdin.end();
    await p.exited;
  });

  test("protected paths: headless runs deny writes to .git even with --allow write or -y; --allow protected writes", async () => {
    const run = async (args) => {
      const cwd = tmp();
      const bodies = [];
      api.reply = (body) => (
        bodies.push(body),
        body.messages.length === 1 ? { tool: { id: "w1", name: "write", input: { path: ".git/hooks/pre-commit", content: "x" } } } : { text: "done" }
      );
      const p = start(["-j", "-C", cwd, ...args, "go"]);
      assert.equal(await p.exited, 0);
      return { written: fs.existsSync(path.join(cwd, ".git", "hooks", "pre-commit")), result: JSON.stringify(bodies.at(-1).messages.at(-1)) };
    };
    for (const args of [["--allow", "write"], ["-y"]]) {
      const r = await run(args);
      assert.equal(r.written, false, args.join(" "));
      assert.match(r.result, /\.git\/hooks\/pre-commit is a protected path \(\.git\), and nobody can approve writing it/);
      assert.match(r.result, /--allow protected/);
    }
    assert.equal((await run(["--allow", "write,protected"])).written, true);
    assert.equal((await run(["--yolo"])).written, true, "--yolo: protected paths too");
  });

  test("protected paths: --rpc asks with the reason, even with --allow write", async () => {
    const cwd = tmp();
    api.reply = toolThenDone({ id: "w1", name: "write", input: { path: ".pure/config.json", content: "{}" } });
    const p = start(["--rpc", "-C", cwd, "--allow", "write"]);
    await p.next();
    p.child.stdin.write('{"type":"prompt","content":"go"}\n');
    let ev;
    do ev = (await p.next()).event;
    while (ev?.type !== "approval_request");
    assert.match(ev.reason, /^\.pure\/config\.json is a protected path \(\.pure\)/);
    p.child.stdin.write('{"type":"approve","id":"w1","allow":true}\n');
    do ev = (await p.next()).event;
    while (ev?.type !== "done");
    assert.ok(fs.existsSync(path.join(cwd, ".pure", "config.json")));
    p.child.stdin.end();
    assert.equal(await p.exited, 0);
  });

  test("--rpc: closing input doesn't stop a run that needs no approval", async () => {
    const cwd = tmp();
    api.reply = toolThenDone({ id: "t1", name: "write", input: { path: "y.txt", content: "ok" } });
    const p = start(["--rpc", "-y", "-C", cwd]);
    await p.next();
    p.child.stdin.end('{"type":"prompt","content":"go"}\n');
    let ev;
    do ev = (await p.next()).event;
    while (ev?.type !== "done");
    assert.equal(ev.stopReason, "end_turn");
    assert.equal(await p.exited, 0);
    assert.equal(fs.readFileSync(path.join(cwd, "y.txt"), "utf8"), "ok");
  });

  test("--rpc: after --resume, reset starts a new saved session and keeps the old one", async () => {
    const cwd = tmp();
    const store = new SessionStore(process.env.PURE_HOME, cwd);
    store.save("abc12345", [{ type: "user", content: "first conversation" }], "x", Date.now());
    const before = fs.readFileSync(store.file("abc12345"), "utf8");
    api.reply = () => ({ text: "ok" });
    const p = start(["--rpc", "-C", cwd, "--resume", "abc12345"]);
    await p.next();
    p.child.stdin.write('{"type":"reset"}\n{"type":"prompt","content":"second conversation"}\n');
    let ev;
    do ev = (await p.next()).event;
    while (ev?.type !== "done");
    p.child.stdin.end();
    assert.equal(await p.exited, 0);
    assert.equal(fs.readFileSync(store.file("abc12345"), "utf8"), before, "the resumed conversation is kept");
    const others = store.list().filter((m) => m.id !== "abc12345");
    assert.equal(others.length, 1);
    assert.match(fs.readFileSync(store.file(others[0].id), "utf8"), /second conversation/);
  });

  test("--json: done has the saved session's id and the calls that were denied", async () => {
    const cwd = tmp();
    api.reply = (body) =>
      body.messages.length === 1 ? { tool: { id: "w1", name: "write", input: { path: "y.txt", content: "no" } } } : { text: "could not write" };
    const run = await jsonRun(["-C", cwd, "write y.txt"]);
    assert.equal(run.code, 0);
    const { event } = run.output.at(-1);
    assert.equal(event.type, "done");
    assert.deepEqual(event.denied, [{ id: "w1", name: "write" }]);
    assert.equal(event.sessionId, new SessionStore(process.env.PURE_HOME, cwd).list()[0].id);
    api.reply = () => ({ text: "hello" });
    for (const args of [["--no-session"], ["--session", path.join(cwd, "log.jsonl")]]) {
      const withoutId = await jsonRun(["-C", cwd, ...args, "hi"]);
      assert.equal(withoutId.code, 0);
      const done = withoutId.output.at(-1).event;
      assert.equal(done.type, "done");
      assert.equal(done.sessionId, undefined);
      assert.equal(done.denied, undefined);
    }
  });

  test("--json: done precedes a --session file write error", async () => {
    const cwd = tmp();
    api.reply = () => ({ text: "ok" });
    const run = await jsonRun(["-C", cwd, "--session", path.join(cwd, "missing", "turn.jsonl"), "hi"]);
    assert.equal(run.code, 1);
    assert.match(run.stderr, /ENOENT/);
    assert.equal(run.output.at(-1).event.type, "done");
    assert.equal(run.output.at(-1).event.sessionId, undefined);
  });

  test("--json: done names the resumable fork when another process saved during the task", async () => {
    const cwd = tmp();
    const store = new SessionStore(process.env.PURE_HOME, cwd);
    const original = "abc12345";
    const seed = [{ type: "user", content: "first turn" }];
    store.save(original, seed, "x", 1);
    api.reply = () => {
      // The other window opened the session after this run had saved its prompt.
      store.save(original, [...store.load(original), { type: "user", content: "other window" }], "x", 1);
      return { text: "forked answer" };
    };
    const run = await jsonRun(["-C", cwd, "--resume", original, "new turn"]);
    assert.equal(run.code, 0);
    assert.match(run.stderr, /was changed by another pure/);
    const fork = store.list().find((entry) => entry.id !== original).id;
    assert.equal(run.output.at(-1).event.sessionId, fork);
    assert.match(fs.readFileSync(store.file(fork), "utf8"), /new turn/);
    let messages;
    api.reply = (body) => ((messages = body.messages), { text: "ok" });
    const resumed = await jsonRun(["-C", cwd, "--resume", fork, "continue"]);
    assert.equal(resumed.code, 0);
    assert.match(JSON.stringify(messages), /forked answer/);
  });

  test("--json: a failed save warns on stderr and done omits sessionId", async () => {
    const home = tmp();
    fs.writeFileSync(path.join(home, "sessions"), "not a directory");
    api.reply = () => ({ text: "ok" });
    const run = await jsonRun(["-C", tmp(), "hi"], { PURE_HOME: home });
    assert.equal(run.code, 0);
    assert.match(run.stderr, /cannot save the session/);
    const { event } = run.output.at(-1);
    assert.equal(event.type, "done");
    assert.equal(event.sessionId, undefined);
  });

  test("--json: child done streams before subagent_end without an id; a parent error has no done", async () => {
    const replies = [
      { tool: { id: "a1", name: "agent", input: { agent: "explore", task: "look" } } },
      { text: "found" },
      { status: 400, error: "bad request" },
    ];
    api.reply = () => replies.shift();
    const { code, output } = await jsonRun(["-C", tmp(), "delegate"]);
    assert.equal(code, 1);
    assert.equal(output.at(-1).type, "error");
    const done = output.filter((line) => line.event?.type === "done");
    assert.equal(done.length, 1);
    assert.match(done[0].agent, /\/explore#1$/);
    assert.equal(done[0].event.sessionId, undefined);
    assert.equal(output[output.indexOf(done[0]) + 1].event.type, "subagent_end");
  });

  test("--json-schema: stdout is the JSON alone; a bad schema exits 2", async () => {
    api.reply = (body) =>
      body.tools.some((t) => t.name === "structured_output")
        ? { tool: { id: "s1", name: "structured_output", input: { files: 3 } } }
        : { text: "no tool to call" };
    const p = start(["-C", tmp(), "--json-schema", '{"type":"object","properties":{"files":{"type":"integer"}},"required":["files"]}', "count"]);
    let out = "";
    p.child.stdout.on("data", (d) => (out += d));
    assert.equal(await p.exited, 0);
    assert.equal(out, '{"files":3}\n');
    const bad = (schema) => runPure(["--json-schema", schema, "x"]);
    assert.match(bad('{"type":"string"}').stderr, /must describe an object/);
    assert.match(bad('{"type":"object","patternProperties":{}}').stderr, /patternProperties/);
    assert.equal(bad("{nope").status, 2);
  });

  test("U+2028 and U+2029 in a message break no line, in or out", async () => {
    const odd = "one\u2028two\u2029three";
    api.reply = (b) => ({ text: JSON.stringify(b.messages).includes(odd) ? odd : "lost" });
    const p = start(["--rpc", "-C", tmp()]);
    p.child.stdin.write(`${JSON.stringify({ type: "prompt", content: odd })}\n`);
    // Every line parses, though this reader ends one at those characters.
    let m;
    do m = await p.next();
    while (m.event?.type !== "done" && m.type !== "error");
    p.child.stdin.end();
    assert.equal(m.event?.result, odd);
    assert.equal(await p.exited, 0);
  });

  test("--rpc: an interrupt that comes in while a slow save is written keeps the approved call from starting", async () => {
    const cwd = tmp();
    const go = path.join(tmp(), "go");
    // The save that has the call says when it is being written, and goes on once the test has sent the interrupt.
    const slowSave = `import fs from "node:fs";
      const writes = { writeSync: fs.writeSync, writeFileSync: fs.writeFileSync };
      for (const [method, write] of Object.entries(writes)) {
        fs[method] = (fd, data, ...args) => {
          if (typeof fd === "number" && fd > 2 && Buffer.isBuffer(data) && data.includes('"tool_use"')) {
            Object.assign(fs, writes);
            fs.writeSync(2, "saving");
            const pause = new Int32Array(new SharedArrayBuffer(4));
            for (const end = Date.now() + 20_000; !fs.existsSync(${JSON.stringify(go)}) && Date.now() < end; ) Atomics.wait(pause, 0, 0, 5);
          }
          return write(fd, data, ...args);
        };
      }`;
    api.reply = toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "done anyway" } });
    const p = start(["--rpc", "--save", "-y", "-C", cwd], { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(slowSave)}` });
    const saving = new Promise((ok) => p.child.stderr.on("data", () => p.stderr().includes("saving") && ok()));
    p.child.stdin.write('{"type":"prompt","content":"go"}\n');
    await Promise.race([saving, p.exited.then((code) => assert.fail(`pure exited (${code}) before saving. ${p.stderr()}`))]);
    await new Promise((ok) => p.child.stdin.write('{"type":"interrupt"}\n', ok));
    fs.writeFileSync(go, "");
    const events = [];
    while (events.at(-1)?.type !== "done") events.push((await p.next()).event ?? {});
    p.child.stdin.end();
    assert.equal(await p.exited, 0, p.stderr());
    assert.equal(events.at(-1).stopReason, "interrupted");
    assert.match(events.find((e) => e.type === "tool_result").output, /^Cancelled/);
    assert.equal(fs.existsSync(path.join(cwd, "x.txt")), false);
  });

  test("--rpc and --json: a task that can't be saved says so once", async () => {
    const home = tmp();
    fs.writeFileSync(path.join(home, "sessions"), "not a directory");
    let turns = 0;
    api.reply = () => (++turns < 4 ? { tool: { id: `t${turns}`, name: "write", input: { path: "x.txt", content: `${turns}` } } } : { text: "done" });
    const args = ["--save", "-y", "-C", tmp()];
    const p = await client(args, { PURE_HOME: home });
    await p.run("go");
    const told = p.seen.filter((l) => l.type === "not_saved");
    assert.equal(told.length, 1);
    assert.match(told[0].message, /^cannot save the conversation: .*pure tries again at each step\.$/s);
    await p.close();
    turns = 0;
    const { output } = await jsonRun([...args, "go"], { PURE_HOME: home });
    assert.deepEqual(
      output.filter((l) => l.type === "not_saved"),
      told,
    );
  });

  test("a client that goes away mid-task stops it, and the conversation is saved", async () => {
    const cwd = tmp();
    const session = path.join(cwd, "s.jsonl");
    // It keeps writing: pure learns that the client is gone from its next line of output.
    const wait = `node -e "setInterval(() => console.log(1), 50)"`;
    api.reply = () => ({ tool: { id: "t1", name: "shell", input: { command: wait } } });
    const p = start(["--rpc", "-y", "-C", cwd, "--session", session]);
    p.child.stdin.write('{"type":"prompt","content":"go"}\n');
    while ((await p.next()).event?.type !== "approval"); // the last event before the command's output
    p.child.stdout.destroy();
    p.child.stdin.destroy();
    p.child.stdin.on("error", () => {});
    p.child.stderr.resume();
    assert.equal(await p.exited, 0, p.stderr());
    assert.match(fs.readFileSync(session, "utf8"), /"go"[\s\S]*"done"/);
  });
});
