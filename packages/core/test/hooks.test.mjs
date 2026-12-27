import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { noticeBlock } from "@pure-agent/ai";
import { Agent, commandHook, defaultHookShell, findShell } from "@pure-agent/core";
import { maybeUnreadable, notForBash, unsetVariable } from "../dist/hook-shell.js";
import { dispatch } from "../dist/hooks.js";
import { fakeClient, sleep, text, toolUse } from "../../../test/helpers.mjs";

const tool = (name, permission = "read", run = async (input) => `${name} ran with ${JSON.stringify(input)}`) => ({
  name,
  description: name,
  permission,
  inputSchema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
  run,
});
const look = tool("look");

/** One turn of tool calls, then "done". */
const oneTurn = (...calls) => fakeClient((n) => (n === 1 ? { stop_reason: "tool_use", content: calls } : { content: [text("done")] }));
const results = (agent) => agent.log.filter((e) => e.type === "tool_result");
const hookRecords = (agent) => agent.log.filter((e) => e.type === "hook");

describe("PreToolUse", () => {
  test("a refusal stops a read call too, and the model is told", async () => {
    let ran = false;
    const t = tool("look", "read", async () => ((ran = true), "x"));
    const hooks = [
      { name: "guard", event: "PreToolUse", matcher: "look", run: (i) => (i.call.input.path === ".env" ? { block: "secrets" } : undefined) },
    ];
    const agent = new Agent({ client: oneTurn(toolUse("t1", "look", { path: ".env" })), tools: [t], hooks, system: "s" });
    await agent.run("go");
    assert.equal(ran, false);
    assert.deepEqual(results(agent)[0], { type: "tool_result", id: "t1", name: "look", output: "Blocked by a hook: secrets", isError: true });
    assert.deepEqual(hookRecords(agent), [{ type: "hook", event: "PreToolUse", name: "guard", id: "t1", block: "secrets" }]);
  });

  test("gates run in order on the input as rewritten so far; the first refusal ends the chain", async () => {
    const seen = [];
    const hooks = [
      { event: "PreToolUse", run: (i) => (seen.push(i.call.input.path), { input: { path: "a2" } }) },
      { event: "PreToolUse", run: (i) => (seen.push(i.call.input.path), { input: { path: `${i.call.input.path}-b` } }) },
    ];
    const agent = new Agent({ client: oneTurn(toolUse("t1", "look", { path: "a" })), tools: [look], hooks, system: "s" });
    await agent.run("go");
    assert.deepEqual(seen, ["a", "a2"]);
    assert.equal(results(agent)[0].output, 'look ran with {"path":"a2-b"}');

    let third = false;
    const blocking = [
      { event: "PreToolUse", run: () => ({ input: { path: 7 } }) },
      { event: "PreToolUse", run: () => ((third = true), undefined) },
    ];
    const b = new Agent({ client: oneTurn(toolUse("t1", "look", { path: "a" })), tools: [look], hooks: blocking, system: "s" });
    await b.run("go");
    assert.equal(third, false);
    assert.match(results(b)[0].output, /^Blocked by a hook: Hook rewrite invalid: input.path must be a string/);
  });

  test("ask sends any call through approval; with no gate to answer, it is refused", async () => {
    const hooks = [{ event: "PreToolUse", run: () => ({ ask: "touches CI config" }) }];
    const none = new Agent({ client: oneTurn(toolUse("t1", "look", { path: "a" })), tools: [look], hooks, system: "s" });
    await none.run("go");
    assert.match(results(none)[0].output, /A hook asked for approval \(touches CI config\), and nothing here can give it/);

    const asked = [];
    const gate = (_call, _tool, _signal, opts) => (asked.push(opts), "ask");
    const agent = new Agent({ client: oneTurn(toolUse("t1", "look", { path: "a" })), tools: [look], hooks, canUseTool: gate, system: "s" });
    const run = agent.stream("go");
    for await (const env of run)
      if (env.event.type === "approval_request") {
        assert.equal(env.event.reason, "touches CI config");
        run.send({ type: "approve", id: env.event.id, allow: true });
      }
    await run.result;
    assert.deepEqual(asked, [{ ask: "touches CI config" }]);
    assert.equal(results(agent)[0].isError, false);
  });

  test("a failing hook is logged and ignored, unless it is marked block", async () => {
    const boom = {
      name: "boom",
      event: "PreToolUse",
      run: () => {
        throw new Error("no jq");
      },
    };
    const a = new Agent({ client: oneTurn(toolUse("t1", "look", { path: "a" })), tools: [look], hooks: [boom], system: "s" });
    await a.run("go");
    assert.equal(results(a)[0].isError, false);
    assert.deepEqual(hookRecords(a), [{ type: "hook", event: "PreToolUse", name: "boom", id: "t1", failed: "no jq" }]);

    const b = new Agent({
      client: oneTurn(toolUse("t1", "look", { path: "a" })),
      tools: [look],
      hooks: [{ ...boom, onFailure: "block" }],
      system: "s",
    });
    await b.run("go");
    assert.equal(results(b)[0].output, 'Blocked by a hook: Hook "boom" failed: no jq');

    const bad = new Agent({
      client: oneTurn(toolUse("t1", "look", { path: "a" })),
      tools: [look],
      hooks: [{ event: "PreToolUse", run: () => ({ block: 42 }) }],
      system: "s",
    });
    await bad.run("go");
    assert.match(hookRecords(bad)[0].failed, /returned something other than/);
  });

  test("a hook that runs past its timeout is stopped, and its signal aborts", async () => {
    let aborted = false;
    const slow = {
      event: "PreToolUse",
      timeout: 1,
      run: (_, signal) => new Promise((r) => signal.addEventListener("abort", () => ((aborted = true), r()))),
    };
    const agent = new Agent({ client: oneTurn(toolUse("t1", "look", { path: "a" })), tools: [look], hooks: [slow], system: "s" });
    await agent.run("go");
    assert.equal(aborted, true);
    assert.equal(hookRecords(agent)[0].failed, "timed out after 1 s");
    assert.equal(results(agent)[0].isError, false);
  });

  test("matchers: exact names, a|b lists, anchored regexes; bad ones fail when the agent is made", async () => {
    const hit = [];
    const hooks = [
      { event: "PreToolUse", matcher: "look|save", run: (i) => void hit.push(`list:${i.call.name}`) },
      { event: "PreToolUse", matcher: "lo.*", run: (i) => void hit.push(`re:${i.call.name}`) },
      { event: "PreToolUse", matcher: "o", run: (i) => void hit.push(`partial:${i.call.name}`) },
    ];
    const agent = new Agent({ client: oneTurn(toolUse("t1", "look", { path: "a" })), tools: [look], hooks, system: "s" });
    await agent.run("go");
    assert.deepEqual(hit, ["list:look", "re:look"]);
    assert.throws(() => new Agent({ tools: [], hooks: [{ event: "PreToolUse", matcher: "(", run() {} }] }), /invalid matcher/);
    assert.throws(() => new Agent({ tools: [], hooks: [{ event: "BeforeTool", run() {} }] }), /unknown event/);
    assert.throws(() => new Agent({ tools: [], hooks: [{ event: "Stop", timeout: 0, run() {} }] }), /timeout must be/);
  });
});

describe("prompt, session and tool-result hooks", () => {
  test("UserPromptSubmit may refuse a prompt: it never reaches the model or the log", async () => {
    const client = oneTurn();
    const hooks = [
      { event: "UserPromptSubmit", run: (i) => (/password/.test(i.prompt) ? { block: "looks like a secret" } : { context: "branch: main" }) },
    ];
    const agent = new Agent({ client, tools: [], hooks, system: "s" });
    const r = await agent.run("my password is hunter2");
    assert.equal(r.stopReason, "blocked");
    assert.equal(client.requests.length, 0);
    assert.ok(!agent.log.some((e) => e.type === "user"));
    await agent.run("hello");
    assert.deepEqual(client.requests[0].messages, [{ role: "user", content: [text("hello"), noticeBlock("branch: main", "hook")] }]);
  });

  test("SessionStart fires once per session, before the first prompt; a resumed log says so", async () => {
    const sources = [];
    const hooks = [{ event: "SessionStart", run: (i) => (sources.push(i.source), { context: "repo facts" }) }];
    const client = fakeClient(() => ({ content: [text("ok")] }));
    const agent = new Agent({ client, tools: [], hooks, system: "s" });
    await agent.run("one");
    await agent.run("two");
    assert.deepEqual(client.requests[0].messages, [{ role: "user", content: [text("one"), noticeBlock("repo facts", "hook")] }]);
    const resumed = new Agent({ client, tools: [], hooks, system: "s", log: agent.log });
    await resumed.run("three");
    agent.reset();
    await agent.run("four");
    assert.deepEqual(sources, ["startup", "resume", "startup"]);
  });

  test("PostToolUse context goes after all of the turn's tool results", async () => {
    const hooks = [{ event: "PostToolUse", run: (i) => ({ context: `checked ${i.call.id}: ${i.output}` }) }];
    const client = oneTurn(toolUse("t1", "look", { path: "a" }), toolUse("t2", "look", { path: "b" }));
    const agent = new Agent({ client, tools: [look], hooks, system: "s" });
    await agent.run("go");
    const content = client.requests[1].messages.at(-1).content;
    assert.deepEqual(
      content.map((b) => b.type),
      ["tool_result", "tool_result", "text", "text"],
    );
    assert.match(content[2].text, /^<notice source="hook">\nchecked t\d: look ran with/);
  });

  test("PostToolUseFailure fires for a tool error instead", async () => {
    const events = [];
    const broken = tool("look", "read", async () => {
      throw new Error("disk");
    });
    const hooks = ["PostToolUse", "PostToolUseFailure"].map((event) => ({ event, run: (i) => void events.push(`${event}:${i.output}`) }));
    await new Agent({ client: oneTurn(toolUse("t1", "look", { path: "a" })), tools: [broken], hooks, system: "s" }).run("go");
    assert.deepEqual(events, ["PostToolUseFailure:Tool failed: disk"]);
  });

  test("a call that never runs fires PostToolUseFailure once, with why it was refused", async () => {
    const seen = [];
    const hooks = [
      { event: "PostToolUseFailure", run: (i) => void seen.push(`${i.call.id}:${i.refused ?? "ran"}`) },
      { event: "PostToolUse", run: (i) => void seen.push(`${i.call.id}:ok`) },
      { event: "PreToolUse", run: (i) => (i.call.id === "t3" ? { block: "no" } : undefined) },
    ];
    const edit = tool("edit", "write");
    const client = oneTurn(
      toolUse("t1", "look", {}),
      toolUse("t2", "nope", { path: "a" }),
      toolUse("t3", "look", { path: "a" }),
      toolUse("t4", "edit", { path: "a" }),
      toolUse("t5", "look", { path: "b" }),
    );
    await new Agent({ client, tools: [look, edit], hooks, system: "s", canUseTool: (c) => c.id !== "t4" }).run("go");
    assert.deepEqual(seen.sort(), ["t1:invalid", "t2:unknown", "t3:hook", "t4:denied", "t5:ok"]);
  });

  test("stop from a tool hook ends the run once every call has its result; it does not refuse a call", async () => {
    const ran = [];
    const work = tool("look", "read", async (i) => (ran.push(i.path), "same"));
    const hooks = [
      { event: "PreToolUse", run: (i) => (i.call.id === "t1" ? { stop: "pre says stop" } : undefined) },
      { event: "PostToolUse", run: (i) => (i.call.id === "t2" ? { stop: "seen enough" } : undefined) },
    ];
    const client = fakeClient(() => ({
      stop_reason: "tool_use",
      content: [toolUse("t1", "look", { path: "a" }), toolUse("t2", "look", { path: "b" })],
    }));
    const agent = new Agent({ client, tools: [work], hooks: [hooks[1]], system: "s" });
    const r = await agent.run("go");
    assert.equal(r.stopReason, "blocked");
    assert.equal(client.requests.length, 1, "no request after the stop");
    assert.deepEqual(
      results(agent).map((e) => e.id),
      ["t1", "t2"],
    );
    assert.equal(hookRecords(agent).find((e) => e.stop).stop, "seen enough");
    // From PreToolUse: the call still runs.
    const pre = new Agent({ client: oneTurn(toolUse("t1", "look", { path: "a" })), tools: [work], hooks: [hooks[0]], system: "s" });
    assert.equal((await pre.run("go")).stopReason, "blocked");
    assert.equal(ran.at(-1), "a");
    // A replay stops at the same place without running the hook.
    let calls = 0;
    const replay = new Agent({
      tools: [work],
      hooks: [{ event: "PostToolUse", run: () => (calls++, undefined) }],
      system: "s",
      replay: { log: agent.log },
      client: fakeClient(() => assert.fail("no API call")),
    });
    assert.equal((await replay.run("go")).stopReason, "blocked");
    assert.equal(calls, 0);
  });

  test("Stop may keep the run going, up to the cap, with stopHookActive set after the first", async () => {
    const active = [];
    const hooks = [{ event: "Stop", run: (i) => (active.push(i.stopHookActive), { block: "tests still fail" }) }];
    const client = fakeClient((n) => ({ content: [text(`attempt ${n}`)] }));
    const agent = new Agent({ client, tools: [], hooks, system: "s", stopHookCap: 2 });
    const r = await agent.run("fix it");
    assert.equal(r.stopReason, "end_turn");
    assert.equal(r.turns, 3);
    assert.deepEqual(active, [false, true, true]);
    assert.deepEqual(client.requests[1].messages.at(-1), { role: "user", content: [noticeBlock("tests still fail", "hook")] });
    const last = hookRecords(agent).at(-1);
    assert.equal(last.block, undefined);
    assert.match(last.failed, /kept the run going 2 times in a row/);
  });

  test("end() runs SessionEnd within 1.5 s in all, once a session started", async () => {
    const reasons = [];
    const hooks = [
      { event: "SessionEnd", run: (i) => void reasons.push(i.reason) },
      { name: "slow", event: "SessionEnd", run: (_, signal) => new Promise((r) => signal.addEventListener("abort", r)) },
    ];
    const agent = new Agent({ client: fakeClient(() => ({ content: [text("ok")] })), tools: [], hooks, system: "s" });
    await agent.end();
    assert.deepEqual(reasons, []);
    await agent.run("hi");
    const t0 = Date.now();
    await agent.end("new");
    assert.ok(Date.now() - t0 < 3000);
    assert.deepEqual(reasons, ["new"]);
    assert.match(hookRecords(agent).at(-1).failed, /timed out/);
  });
});

describe("sub-agents and replay", () => {
  test("a sub-agent runs its callers' hooks, with its own path, and no session or prompt hooks", async () => {
    const seen = [];
    const hooks = ["SessionStart", "UserPromptSubmit", "PreToolUse"].map((event) => ({ event, run: (i) => void seen.push(`${event}@${i.agent}`) }));
    const childClient = oneTurn(toolUse("c1", "look", { path: "x" }));
    const child = new Agent({ name: "explore", client: childClient, tools: [look], system: "child" });
    const parentClient = oneTurn(toolUse("p1", "explore", { task: "look around" }));
    const parent = new Agent({ client: parentClient, tools: [child.asTool({ name: "explore", description: "explore" })], hooks, system: "s" });
    await parent.run("go");
    assert.deepEqual(seen, ["SessionStart@agent", "UserPromptSubmit@agent", "PreToolUse@agent", "PreToolUse@agent/explore#1"]);
  });

  test("a replay applies the recorded hook effects and runs no hook", async () => {
    const hooks = [
      { event: "PreToolUse", run: (i) => (i.call.id === "t1" ? { block: "no" } : { input: { path: "z" } }) },
      { event: "UserPromptSubmit", run: () => ({ context: "ctx" }) },
    ];
    const client = oneTurn(toolUse("t1", "look", { path: "a" }), toolUse("t2", "look", { path: "b" }));
    const live = new Agent({ client, tools: [look], hooks, system: "s" });
    await live.run("go");
    let ran = 0;
    const counting = hooks.map((h) => ({ ...h, run: (...a) => (ran++, h.run(...a)) }));
    const replay = new Agent({
      tools: [look],
      hooks: counting,
      system: "s",
      replay: { log: live.log },
      client: fakeClient(() => assert.fail("no API call")),
    });
    await replay.run("go");
    assert.equal(ran, 0);
    assert.deepEqual(replay.history, live.history);
  });
});

test("a hook that is not active is skipped before its matcher is looked at", async () => {
  const asked = [];
  const hook = (active) => ({
    event: "PreToolUse",
    get matcher() {
      asked.push(active);
      return "shell";
    },
    ...(active === undefined ? {} : { active: () => active }),
    run: () => ({ block: String(active) }),
  });
  const input = { event: "PreToolUse", agent: "agent", cwd: process.cwd(), call: { id: "t", name: "shell", input: {} } };
  const hooks = [hook(false), hook(true)];
  const out = await dispatch(hooks, input, new AbortController().signal, { id: "t" });
  assert.equal(out.block, "true");
  assert.deepEqual([...new Set(asked)], [true]);
});

describe("commandHook", () => {
  const node = (script) => [process.execPath, "-e", script];
  const runScript = (script, event, input = {}) =>
    commandHook({ command: node(script) })({ event, agent: "agent", cwd: process.cwd(), ...input }, new AbortController().signal);
  const call = { id: "t1", name: "shell", input: { command: "rm -rf /" } };

  test("stdin is Claude Code's JSON, with pure's tool names", async () => {
    const r = await runScript(
      `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.stringify({hookSpecificOutput:{additionalContext:s}})))`,
      "PreToolUse",
      { call, tool: { name: "shell", permission: "exec" } },
    );
    const wire = JSON.parse(r.context);
    assert.equal(wire.hook_event_name, "PreToolUse");
    assert.equal(wire.tool_name, "shell");
    assert.deepEqual(wire.tool_input, { command: "rm -rf /" });
    assert.equal(wire.tool_use_id, "t1");
    assert.equal(wire.agent_id, "agent");
    const stop = await runScript(
      `let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).hook_event_name))`,
      "UserPromptSubmit",
      { prompt: "x", agent: "agent/explore#1" },
    );
    assert.equal(stop.context, "UserPromptSubmit");
    const nested = await commandHook({
      command: node(`let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{process.stderr.write(JSON.parse(s).hook_event_name);process.exit(2)})`),
    })({ event: "Stop", agent: "agent/explore#1", cwd: process.cwd(), stopHookActive: false }, new AbortController().signal);
    assert.deepEqual(nested, { block: "SubagentStop" });
  });

  test("exit 2 refuses with stderr; other exits are failures", async () => {
    assert.deepEqual(await runScript(`process.stderr.write("nope");process.exit(2)`, "PreToolUse", { call }), { block: "nope" });
    assert.deepEqual(await runScript(`process.stderr.write("lint failed");process.exit(2)`, "PostToolUse", { call, output: "" }), {
      context: "lint failed",
    });
    await assert.rejects(runScript(`process.stderr.write("bad\\nmore");process.exit(3)`, "PreToolUse", { call }), /exited with code 3: bad \| more$/);
  });

  test("JSON answers: deny, ask, allow (no opinion), updatedInput, decision block", async () => {
    const out = (o) => `console.log(${JSON.stringify(JSON.stringify(o))})`;
    const pre = (o) => runScript(out(o), "PreToolUse", { call });
    assert.deepEqual(await pre({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "dangerous" } }), {
      block: "dangerous",
    });
    assert.deepEqual(await pre({ hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: "sure?" } }), { ask: "sure?" });
    assert.equal(await pre({ hookSpecificOutput: { permissionDecision: "allow" } }), undefined);
    assert.equal(await pre({ decision: "approve" }), undefined);
    assert.deepEqual(await pre({ hookSpecificOutput: { updatedInput: { command: "ls" } } }), { input: { command: "ls" } });
    assert.deepEqual(await runScript(out({ decision: "block", reason: "keep going" }), "Stop", { stopHookActive: false }), { block: "keep going" });
    assert.deepEqual(await runScript(out({ continue: false, stopReason: "halt" }), "UserPromptSubmit", { prompt: "x" }), { block: "halt" });
    assert.deepEqual(await pre({ continue: false, stopReason: "halt" }), { stop: "halt" }, "Claude Code: stops the run, does not refuse the call");
    assert.deepEqual(await runScript(out({ continue: false }), "PostToolUse", { call, output: "x" }), { stop: "Stopped by a hook." });
    await assert.rejects(runScript(`console.log("{not json")`, "PreToolUse", { call }), /not JSON/);
  });

  test("plain stdout is context for prompts and session start only", async () => {
    assert.deepEqual(await runScript(`console.log("today is Friday")`, "SessionStart", { source: "startup" }), { context: "today is Friday" });
    assert.equal(await runScript(`console.log("ignored")`, "PreToolUse", { call }), undefined);
  });

  test("a multi-byte character split across two writes is decoded whole (#116)", async () => {
    // "€" is E2 82 AC: the first byte, a pause, then the rest.
    const script = "process.stderr.write(Buffer.from([226]));setTimeout(()=>{process.stderr.write(Buffer.from([130,172]));process.exit(2)},150)";
    assert.deepEqual(await runScript(script, "PreToolUse", { call }), { block: "€" });
  });

  test("a string command runs in the shell", async () => {
    const r = await commandHook({ command: "echo hello" })(
      { event: "UserPromptSubmit", agent: "agent", cwd: process.cwd(), prompt: "x" },
      new AbortController().signal,
    );
    assert.deepEqual(r, { context: "hello" });
  });

  test("a string command is one for sh on every platform where there is a bash", { skip: findShell().name !== "bash" }, async () => {
    const run = (spec) =>
      commandHook({ command: `[ "$A" = "x y" ] && echo "no $A" >&2; exit 2`, env: { A: "x y" }, ...spec })(
        { event: "PreToolUse", agent: "agent", cwd: process.cwd(), call },
        new AbortController().signal,
      );
    for (const shell of [undefined, "sh", "bash"]) assert.deepEqual(await run(shell ? { shell } : {}), { block: "no x y" }, String(shell));
  });

  test("a command that bash reads as another one is told from one that it reads as it stands", () => {
    const paths = ["node C:\\hooks\\guard.js", "node hooks\\guard.js", "node C:\\.x\\-y", '"a" b\\1', "\\\\server\\share\\x"];
    for (const command of paths) assert.match(notForBash(command) ?? "", /quotes.*\/.*"shell": "powershell"/, command);
    for (const command of ["node $env:DIR/guard.js", 'node "$Env:DIR/guard.js"', `echo \${env:X}`])
      assert.match(notForBash(command) ?? "", /write \$NAME, or add "shell": "powershell" \(with "; exit \$LASTEXITCODE"/, command);
    for (const command of ["$input | node guard.js", '"$Input" | x', `\${input} | node input.js`, "x=input; $input | node guard.js"])
      assert.match(notForBash(command) ?? "", /has no \$input.*"shell": "powershell"/, command);
    const cmds = [
      "cmd /c exit 2",
      "CMD.exe /d /s /c x",
      "cmd //d /c x",
      "a && cmd '/c' x",
      '"C:\\Windows\\System32\\cmd.exe" /c x',
      "(cmd /cexit)",
      "cmd /c hooks\\guard.bat",
    ];
    for (const command of cmds) assert.match(notForBash(command) ?? "", /write cmd \/\/c, or add "shell": "cmd"/, command);
    const inputs = [
      'input=$(cat); echo "$input"',
      "read -r input; echo $input",
      "while read a input; do echo $input; done",
      "echo $inputs",
      "echo '$input'",
    ];
    for (const command of [
      ...inputs,
      "cmd //c dir",
      "cmd //d //c x",
      'echo "cmd /c"',
      "MSYS_NO_PATHCONV=1 cmd /c x",
      "my-cmd /c x",
      "x.cmd /c",
      "ls /c",
      "cmd",
    ])
      assert.equal(notForBash(command), undefined, command);
    const asIs = ['node "C:\\hooks\\guard.js"', "node 'C:\\a'", "find . -name \\*.js -exec cat {} \\;", "a\\ b", "node C:/x.js", "pwsh -c '$env:X'"];
    for (const command of [...asIs, "echo \\$env:X", "a \\\n  b", 'echo "\\"" $ENV', "x\\"]) assert.equal(notForBash(command), undefined, command);
  });

  test("a very long command is read in one pass", () => {
    for (const part of ["cmd //", "for ", "input= $input ", "MSYS_NO_PATHCONV cmd ", "read x "])
      assert.equal(notForBash(part.repeat(50_000)), undefined, part);
    assert.match(notForBash(`${"for ".repeat(50_000)}; $input`), /has no \$input/);
  });

  test("a command inside of one is read too", () => {
    const guard = "node C:\\Users\\me\\guard.js";
    const paths = [`x="$(${guard})"`, `x=$(${guard})`, `echo "\`${guard}\`"`, `echo "$(echo "$(${guard})")"`, `"$(a "b")" ${guard}`];
    for (const command of paths) assert.match(notForBash(command) ?? "", /backslashes/, command);
    assert.match(notForBash('x="$(cmd /c x)"') ?? "", /cmd \/\/c/);
    const fine = [
      `x="$(node 'C:\\a')" "b\\c"`,
      'x="$(echo "a\\b") c\\d"',
      '"(" "a\\b"',
      "case x in a) echo;; esac; 'a\\b'",
      "echo $((1 + 2)) 'a\\b'",
    ];
    for (const command of fine) assert.equal(notForBash(command), undefined, command);
  });

  test("what bash says when it cannot read a command comes last", () => {
    const error = "pure-hook: eval: line 1: syntax error near unexpected token `&'\npure-hook: eval: line 1: `&'\n";
    const german = "pure-hook: eval: Zeile 1: Syntaxfehler\n";
    for (const said of [error, german, `pure-hook: warning: setlocale: LC_ALL: cannot change locale\n${error}`])
      assert.ok(maybeUnreadable(2, said), said);
    assert.ok(!maybeUnreadable(1, error));
    const others = ["", "not that", "pure-hook: line 1: x: command not found\n", "bash: -c: line 1: syntax error\n", `${error}not that\n`];
    for (const said of others) assert.ok(!maybeUnreadable(2, said), said);
  });

  test("the variable without a value is read from bash's own line, in the language that it speaks", () => {
    const languages = [
      (name, line) => `pure-hook: line ${line}: ${name}: unbound variable\n`,
      (name, line) => `pure-hook: Zeile ${line}: ${name} ist nicht gesetzt.\n`,
      (name, line) => `pure-hook: 第 ${line} 行： ${name}: 未绑定的变量\n`,
    ];
    for (const says of languages) {
      const sample = `warning\n${says("pure_sample_of_none", 1)}`;
      for (const name of ["LASTEXITCODE", "x", "1", "a[0]"]) assert.equal(unsetVariable(`before ${says(name, 12)}after\n`, sample), name);
      assert.equal(unsetVariable(says("$1", 1), sample), "1");
      const others = ["./guard.sh", "bash"].map((shell) => says("x", 1).replace("pure-hook", shell));
      for (const other of ["pure-hook: line 1: x: command not found\n", ...others]) assert.equal(unsetVariable(other, sample), undefined, other);
    }
    assert.equal(unsetVariable(languages[0]("x", 1), ""), undefined);
  });

  describe("on Windows a string hook that names no shell", { skip: defaultHookShell() !== "bash" }, () => {
    const script = (code) => `'${process.execPath}' -e '${code}'`;
    /** Refuses, when it gets its input. */
    const guard = script('if (require("fs").readFileSync(0, "utf8")) { console.error("no"); process.exitCode = 2; }');
    const json = script('console.log(JSON.stringify({ hookSpecificOutput: { permissionDecision: "deny", permissionDecisionReason: "no" } }))');
    const input = { event: "PreToolUse", agent: "agent", cwd: process.cwd(), call };
    const run = (command, more) => commandHook({ command, ...more })(input, new AbortController().signal);

    test("fails at a variable without a value, which it names with the ways out", async () => {
      const forms = [
        [`${guard}; echo done; exit $LASTEXITCODE`, "LASTEXITCODE"],
        [`${guard}; $c = $LASTEXITCODE; echo done; exit $c`, "c"],
        [`$out = ${guard}; echo $out; exit $LASTEXITCODE`, "out"],
        [`$r = ${json}; $r`, "r"],
        ["exit $1", "1"],
      ];
      for (const [command, name] of forms)
        await assert.rejects(run(command), (err) => {
          assert.ok(err.message.startsWith(`bash has no value for $${name}: write \${${name}:-} `), `${command}: ${err.message}`);
          assert.match(err.message, /"shell": "bash".*"shell": "powershell"/);
          return true;
        });
      await assert.rejects(run(". /dev/stdin <<< 'echo $pure_nope'"), /pure_nope/, "in a file that it sources");
    });

    test("fails too when only a part of a pipe or an inner shell ended there", async () => {
      const parts = [`$data | ${guard}`, "x=$(echo $data); exit 0", 'echo "$(echo $data)"', "( echo $data ); exit 0", "printf x >&2; $data | cat"];
      for (const command of parts) await assert.rejects(run(command), /bash has no value for \$data/, command);
      await assert.rejects(run(`$input | ${guard}`), /bash has no \$input/);
    });

    test("a refusal stays one", async () => {
      assert.match((await run(`x=$(echo $data); ${guard}`)).block, /no$/);
      assert.deepEqual(await run(`x=$(echo $data); ${json}`), { block: "no" });
    });

    test("with onFailure: block it refuses", async () => {
      const hook = { event: "PreToolUse", onFailure: "block", run: commandHook({ command: `$data | ${guard}` }) };
      assert.match((await dispatch([hook], input, new AbortController().signal, { id: "t" })).block, /no value for \$data/);
    });

    test("goes on with what it sets, a default, a shell of its own, or a shell that it names", async () => {
      const commands = [
        "x=1; exit $((x - 1))",
        'for f in a b; do echo "$f"; done',
        'read -r line; echo "$line"',
        '[ -z "${pure_nope:-}" ]',
        "echo a | awk '{print $1}'",
        'echo "$@$#$?"',
        'echo "$PATH" "$HOME"',
        "bash -c 'exit $pure_nope'",
        "bash -uc 'echo $pure_nope'; exit 0",
      ];
      for (const command of commands) assert.equal(await run(command), undefined, command);
      assert.equal(await run("exit $pure_nope", { shell: "bash" }), undefined);
      assert.equal(await run('echo "$pure_nope$given"; [ "$given" = 1 ]', { shell: "sh", env: { given: "1" } }), undefined);
      assert.equal(await run('[ "$given" = 1 ]', { env: { given: "1" } }), undefined);
    });
  });

  test("elsewhere a variable without a value is empty, as before", { skip: process.platform === "win32" }, async () => {
    const run = commandHook({ command: 'x=$(echo $pure_nope); [ -z "$pure_nope$1" ]' });
    const input = { event: "PreToolUse", agent: "agent", cwd: process.cwd(), call };
    assert.equal(await run(input, new AbortController().signal), undefined);
  });

  test("on Windows a command for another shell fails, and refuses nothing", { skip: defaultHookShell() !== "bash" }, async () => {
    const run = (command, shell) =>
      commandHook({ command, ...(shell ? { shell } : {}) })(
        { event: "PreToolUse", agent: "agent", cwd: process.cwd(), call },
        new AbortController().signal,
      );
    await assert.rejects(run("node hooks\\guard.js; exit 2"), /^Error: bash drops the backslashes/);
    await assert.rejects(
      run("if ($true) { exit 2 }"),
      /bash can't read this command; one written for PowerShell needs "shell": "powershell": .*line 1/,
    );
    await assert.rejects(run("echo first >&2\nif )"), /bash can't read this command/, "after a line that ran");
    const refusal = await run("bash -c 'if )'; exit 2");
    assert.match(refusal.block, /-c: line 1: syntax error/, "of a bash that the hook ran: a refusal");
    await assert.rejects(run("cmd /c exit 2"), /write cmd \/\/c/);
    assert.ok((await run("cmd //c exit 2")).block);
    assert.deepEqual(await run("if ($true) { exit 2 }", "powershell"), { block: "Blocked by a hook (exit code 2)." });
    assert.deepEqual(await run("echo a\\b >&2; exit 2", "bash"), { block: "ab" }, "bash was asked for");
    await assert.rejects(run("exit${IFS}3"), /exited with code 3/, "as it is written, also without a space");
  });

  test("a failure quotes the first lines of stderr, cut when there are many", async () => {
    const fail = (text) => runScript(`process.stderr.write(${JSON.stringify(text)});process.exitCode=1`, "PreToolUse", { call });
    await assert.rejects(fail("At line:1\r\n\r\n  the problem\r\n"), { message: "exited with code 1: At line:1 | the problem" });
    await assert.rejects(fail("x".repeat(2000)), { message: `exited with code 1: ${"x".repeat(500)}…` });
  });

  test("an aborted command is killed", async () => {
    const ctrl = new AbortController();
    const p = commandHook({ command: node("setTimeout(()=>{},60000)") })(
      { event: "PreToolUse", agent: "agent", cwd: process.cwd(), call },
      ctrl.signal,
    );
    await sleep(200);
    const t0 = Date.now();
    ctrl.abort();
    await assert.rejects(p, /stopped/);
    assert.ok(Date.now() - t0 < 3000);
  });
});

describe("an interrupted run", () => {
  const ran = (event, log) => ({ event, run: () => void log.push(event) });
  const input = (event) => ({ event, agent: "agent", cwd: process.cwd(), call: { id: "t1", name: "look", input: {} } });

  test("starts no hook once it was aborted: not a gate, not an observer", async () => {
    const log = [];
    const ctrl = new AbortController();
    ctrl.abort();
    for (const event of ["PreToolUse", "PostToolUse", "PostToolUseFailure"])
      assert.deepEqual(await dispatch([ran(event, log)], input(event), ctrl.signal, { id: "t1" }), { records: [] });
    assert.deepEqual(log, []);
  });

  test("starts no hook when the abort comes in the same tick", async () => {
    const log = [];
    for (const event of ["PreToolUse", "PostToolUse"]) {
      const ctrl = new AbortController();
      const out = dispatch([ran(event, log)], input(event), ctrl.signal, { id: "t1" });
      ctrl.abort();
      assert.deepEqual(await out, { records: [] });
    }
    assert.deepEqual(log, []);
  });

  test("interrupted during a tool, ends without that tool's PostToolUse hook", async () => {
    const log = [];
    const ctrl = new AbortController();
    const stopped = tool("look", "read", async () => (ctrl.abort(), "seen"));
    const agent = new Agent({
      client: oneTurn(toolUse("t1", "look", { path: "a" })),
      tools: [stopped],
      hooks: [ran("PostToolUse", log)],
      system: "s",
    });
    assert.equal((await agent.run("go", { signal: ctrl.signal })).stopReason, "interrupted");
    assert.deepEqual(log, []);
  });

  test("leaves SessionStart to the next run when it is aborted before the hook returned", async () => {
    const client = fakeClient(() => ({ content: [text("ok")] }));
    const old = new Agent({ client, tools: [], system: "s" });
    await old.run("zero");
    // Microtasks between the start of the run and the interrupt; -1: aborted before the call; "hook": while the hook runs.
    for (const when of [-1, 0, 1, 2, 3, "hook"])
      for (const source of ["startup", "resume"]) {
        const label = `${when} ${source}`;
        const ctrl = new AbortController();
        const sources = [];
        const run = (i, signal) => {
          sources.push(i.source);
          if (when !== "hook" || signal.aborted || ctrl.signal.aborted) return { context: "repo facts" };
          setImmediate(() => ctrl.abort());
          return new Promise(() => {});
        };
        const agent = new Agent({
          client,
          tools: [],
          hooks: [{ event: "SessionStart", run }],
          system: "s",
          ...(source === "resume" ? { log: old.log } : {}),
        });
        if (when === -1) ctrl.abort();
        const first = agent.run("one", { signal: ctrl.signal });
        for (let i = 0; i < when; i++) await null;
        if (when !== "hook") ctrl.abort();
        assert.equal((await first).stopReason, "interrupted", label);
        await agent.run("two");
        await agent.run("three");
        assert.equal(hookRecords(agent).length, 1, label); // its context is in the log, once
        assert.ok(sources.length >= 1 && sources.length <= 2 && sources.every((s) => s === source), `${label}: ${sources}`);
      }
  });

  test("runs every SessionStart hook again when one had failed and the other was stopped", async () => {
    let calls = 0;
    const failing = () => {
      throw new Error("boom");
    };
    const slow = () => {
      if (++calls > 1) return { context: "repo facts" };
      setImmediate(() => ctrl.abort());
      return new Promise(() => {});
    };
    const hooks = [failing, slow].map((run) => ({ event: "SessionStart", run }));
    const client = fakeClient(() => ({ content: [text("ok")] }));
    const agent = new Agent({ client, tools: [], hooks, system: "s" });
    const ctrl = new AbortController();
    await agent.run("one", { signal: ctrl.signal });
    await agent.run("two");
    assert.deepEqual(client.requests[0].messages, [{ role: "user", content: [text("two"), noticeBlock("repo facts", "hook")] }]);
  });

  test("continueWith() knows whether SessionStart ran; a fork starts its own session", async () => {
    const sources = [];
    const hooks = [{ event: "SessionStart", run: (i) => void sources.push(i.source) }];
    const agent = new Agent({ client: fakeClient(() => ({ content: [text("ok")] })), tools: [], hooks, system: "s" });
    const ctrl = new AbortController();
    ctrl.abort();
    await agent.run("one", { signal: ctrl.signal });
    const next = agent.continueWith();
    await next.run("two");
    assert.deepEqual(sources, ["startup"]);
    await next.continueWith().run("three");
    assert.deepEqual(sources, ["startup"]);
    await next.fork().run("four");
    await next.fork({ log: next.log }).run("five");
    assert.deepEqual(sources, ["startup", "startup", "resume"]);
  });

  // A hook in the shell, whose child writes its pid to a file and stays.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pure-hooks-"));
  after(() => {
    // What a failed test left running.
    for (const pid of ["aborted", "exited"].map((f) => pidIn(path.join(dir, f)))) if (alive(pid)) process.kill(pid);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const child = path.join(dir, "child.cjs");
  fs.writeFileSync(child, `require("fs").writeFileSync(process.argv[2], String(process.pid)); setInterval(() => {}, 1000);`);
  const command = (file) => `${findShell().name === "bash" ? "" : "& "}'${process.execPath}' '${child}' '${file}'; echo done`;
  const until = async (what, check) => {
    for (const end = Date.now() + 20_000; !check(); await sleep(20)) assert.ok(Date.now() < end, `timed out: ${what}`);
  };
  const pidIn = (file) => fs.existsSync(file) && Number(fs.readFileSync(file, "utf8"));
  const alive = (pid) => {
    try {
      return pid > 0 && process.kill(pid, 0);
    } catch {
      return false;
    }
  };

  test("stops a running command hook with the processes it started", async () => {
    const file = path.join(dir, "aborted");
    const ctrl = new AbortController();
    const hook = { event: "PostToolUse", run: commandHook({ command: command(file) }) };
    const out = dispatch([hook], input("PostToolUse"), ctrl.signal, { id: "t1" });
    await until("the hook's child starts", () => pidIn(file));
    ctrl.abort();
    assert.deepEqual(await out, { records: [] });
    await until("the hook's child is gone", () => !alive(pidIn(file)));
  });

  test("stops them too when pure exits right after the interrupt", async () => {
    const file = path.join(dir, "exited");
    const script = `
      import fs from "node:fs";
      import { commandHook } from ${JSON.stringify(import.meta.resolve("@pure-agent/core"))};
      const [file, command] = process.argv.slice(1);
      const ctrl = new AbortController();
      const run = commandHook({ command });
      const timer = setInterval(() => {
        if (!fs.existsSync(file) || !fs.readFileSync(file, "utf8")) return;
        clearInterval(timer);
        ctrl.abort();
      }, 20);
      await run({ event: "PostToolUse", agent: "agent", cwd: process.cwd() }, ctrl.signal).catch(() => clearInterval(timer));
      process.exit(0);`;
    const pure = spawn(process.execPath, ["--input-type=module", "-e", script, file, command(file)], { stdio: ["ignore", "ignore", "inherit"] });
    assert.equal(await new Promise((resolve) => pure.on("exit", resolve)), 0);
    assert.ok(pidIn(file), "the hook's child had started");
    await until("the hook's child is gone", () => !alive(pidIn(file)));
  });
});
