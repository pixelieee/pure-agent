import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { Agent, LocalExecutor, edit, fold, fromJSONL, glob, grep, ls, read, shell, toJSONL, validate, write } from "@pure-agent/core";
import { fakeClient, sleep, text, toolUse } from "../../../test/helpers.mjs";

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-test-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const exec = new LocalExecutor(dir);
const ctx = { exec, signal: new AbortController().signal, agent: "test", emit() {}, attach: () => () => {} };
const win = process.platform === "win32";
// Commands are written for the shell the executor found: bash (Git Bash on Windows), or PowerShell.
const ps = exec.shell === "PowerShell";

describe("tools", () => {
  test("write creates nested files", async () => {
    assert.match(await write.run({ path: "src/a.ts", content: "const a = 1;\nconst b = 2;\n" }, ctx), /Created src\/a.ts/);
  });
  test("read numbers lines and pages", async () => {
    assert.match(await read.run({ path: "src/a.ts" }, ctx), /^1\tconst a = 1;/m);
    const p = await read.run({ path: "src/a.ts", offset: 1, limit: 1 }, ctx);
    assert.match(p, /\(1 more lines/);
    // The file ends with a newline; that is not an extra, empty line.
    assert.equal(await read.run({ path: "src/a.ts", offset: 2, limit: 1 }, ctx), "2\tconst b = 2;");
  });
  test("read and edit say when a path is a directory", async () => {
    await assert.rejects(read.run({ path: "src" }, ctx), /src is a directory/);
    await assert.rejects(edit.run({ path: "src", old_text: "a", new_text: "b" }, ctx), /src is a directory/);
  });
  test("grep matches ^ on line 1 of a file with a BOM", async () => {
    fs.writeFileSync(path.join(dir, "bom-grep.txt"), "\ufeffneedle\n");
    assert.equal(await grep.run({ pattern: "^needle$" }, ctx), "bom-grep.txt:1: needle");
    fs.rmSync(path.join(dir, "bom-grep.txt"));
  });
  test("edit: unique match, ambiguity, replace_all", async () => {
    await edit.run({ path: "src/a.ts", old_text: "const a = 1;", new_text: "const a = 10;" }, ctx);
    await assert.rejects(edit.run({ path: "src/a.ts", old_text: "const", new_text: "let" }, ctx), /occurs 2 times/);
    await assert.rejects(edit.run({ path: "src/a.ts", old_text: "nope", new_text: "x" }, ctx), /not found/);
    await edit.run({ path: "src/a.ts", old_text: "const", new_text: "let", replace_all: true }, ctx);
    assert.equal(fs.readFileSync(path.join(dir, "src/a.ts"), "utf8"), "let a = 10;\nlet b = 2;\n");
  });
  test("edit keeps CRLF line endings", async () => {
    fs.writeFileSync(path.join(dir, "crlf.txt"), "one\r\ntwo\r\nthree\r\n");
    await edit.run({ path: "crlf.txt", old_text: "one\ntwo", new_text: "uno\ndos" }, ctx);
    assert.equal(fs.readFileSync(path.join(dir, "crlf.txt"), "utf8"), "uno\r\ndos\r\nthree\r\n");
  });
  test("edit refuses a file that isn't UTF-8 instead of corrupting it", async () => {
    const latin1 = Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a, 0x78, 0x0a]); // "café", "x" in Latin-1
    fs.writeFileSync(path.join(dir, "latin1.txt"), latin1);
    await assert.rejects(edit.run({ path: "latin1.txt", old_text: "x", new_text: "y" }, ctx), /not UTF-8/);
    assert.deepEqual(fs.readFileSync(path.join(dir, "latin1.txt")), latin1);
    await assert.rejects(read.run({ path: "latin1.txt" }, ctx), /^.*latin1\.txt: not UTF-8/);
    // grep only reads, so it still finds ASCII text in the same file.
    assert.equal(await grep.run({ pattern: "^x$" }, ctx), "latin1.txt:2: x");
    fs.rmSync(path.join(dir, "latin1.txt"));
  });
  test("edit keeps a UTF-8 BOM", async () => {
    fs.writeFileSync(path.join(dir, "bom.txt"), Buffer.from([0xef, 0xbb, 0xbf, 0x61, 0x0a]));
    await edit.run({ path: "bom.txt", old_text: "a", new_text: "b" }, ctx);
    assert.deepEqual([...fs.readFileSync(path.join(dir, "bom.txt"))], [0xef, 0xbb, 0xbf, 0x62, 0x0a]);
    fs.rmSync(path.join(dir, "bom.txt"));
  });
  test("paths outside the working directory are refused", async () => {
    await assert.rejects(read.run({ path: "../outside.txt" }, ctx), /outside the working directory/);
    await assert.rejects(write.run({ path: path.join(os.tmpdir(), "x.txt"), content: "" }, ctx), /outside/);
  });
  test("a Git Bash path into the working directory is refused with the path to use", { skip: process.platform !== "win32" }, async () => {
    const bash = (p) => p.replace(/^([A-Z]):/i, (_, drive) => `/${drive.toLowerCase()}`).replaceAll("\\", "/");
    const file = path.join(dir, "a.txt");
    await assert.rejects(read.run({ path: bash(file) }, ctx), (err) => {
      const meant = /outside the working directory\. That is a Git Bash path: use "(.+)" here\.$/.exec(err.message)?.[1];
      assert.equal(path.resolve(meant), file);
      return true;
    });
    await assert.rejects(read.run({ path: bash(path.join(os.tmpdir(), "x.txt")) }, ctx), /outside the working directory\.$/);
  });
  test("a working directory given by its Windows short name still works", { skip: process.platform !== "win32" }, async (t) => {
    // `for %I in (dir) do @echo %~sI` prints the 8.3 short form, when the volume has one.
    const { execSync } = await import("node:child_process");
    const short = execSync(`for %I in ("${dir}") do @echo %~sI`, { shell: "cmd.exe", encoding: "utf8", windowsHide: true }).trim();
    if (short.toLowerCase() === dir.toLowerCase()) return t.skip("no 8.3 name on this volume");
    const viaShort = new LocalExecutor(short);
    assert.equal(await viaShort.resolve("x.txt"), path.join(dir, "x.txt"));
  });
  test("glob, grep, ls skip ignored dirs", async () => {
    fs.mkdirSync(path.join(dir, "node_modules/x"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules/x/skip.ts"), "let a");
    assert.equal(await glob.run({ pattern: "**/*.ts" }, ctx), "src/a.ts");
    assert.equal(await grep.run({ pattern: "let b", glob: "*.ts" }, ctx), "src/a.ts:2: let b = 2;");
    assert.equal(await grep.run({ pattern: "zzz" }, ctx), "No matches.");
    assert.match(await ls.run({}, ctx), /node_modules\/\nsrc\/\ncrlf.txt/);
  });
  test("shell reports exit codes and timeouts", async () => {
    const r = await shell.run({ command: ps ? "Write-Output hello; exit 3" : "echo hello; exit 3" }, ctx);
    assert.match(r, /Exit code: 3/);
    assert.match(r, /stdout:\nhello/);
    const t = await shell.run({ command: ps ? "Start-Sleep -Seconds 10" : "sleep 10", timeout_seconds: 1 }, ctx);
    assert.match(t, /timed out after 1s/);
  });
  test("a timeout also stops processes the command started", async () => {
    // The command starts a child, writes its PID, and waits for it. After the timeout, the child
    // must be gone too, not just the shell.
    fs.rmSync(path.join(dir, "child.pid"), { force: true });
    // A Node script starts the child, so child.pid holds an OS process ID in any shell (Git Bash's $! is its own).
    const spawner = path.join(dir, "spawner.js");
    fs.writeFileSync(
      spawner,
      'const c = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]); require("node:fs").writeFileSync("child.pid", String(c.pid));',
    );
    const command = `${ps ? "& " : ""}"${process.execPath}" "${spawner}"`;
    // A cold PowerShell on a busy CI runner can take several seconds just to start the child, so the
    // timeout there leaves room for child.pid to be written before the kill.
    const secs = win ? 8 : 2;
    const started = Date.now();
    const t = await shell.run({ command, timeout_seconds: secs }, ctx);
    assert.match(t, new RegExp(`timed out after ${secs}s`));
    // Before exec would stop waiting for the kill (10 s), with room for a busy machine.
    assert.ok(Date.now() - started < secs * 1000 + 9000, `took ${Date.now() - started} ms`);
    const pid = Number(fs.readFileSync(path.join(dir, "child.pid"), "utf8").trim());
    await sleep(300);
    assert.throws(() => process.kill(pid, 0), /ESRCH/, `child ${pid} is still running`);
  });
  test("a background process left holding the output doesn't hang the call", async () => {
    // The shell exits at once; the process it left behind keeps stdout open.
    const command = ps ? "cmd /c start /b ping -n 15 127.0.0.1" : "(sleep 15 &)";
    // Run it outside the test directory: on Windows the survivor would keep that directory locked.
    const r = await exec.exec(command, { cwd: os.tmpdir() });
    assert.equal(r.killed, undefined, "nothing was killed");
    assert.match(r.stderr, /a background process that the command started is still running/);
  });
  test("an already-interrupted call doesn't start the command", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const r = await exec.exec(ps ? "Set-Content started.txt x" : "echo x > started.txt", { signal: ctrl.signal });
    assert.equal(r.killed, "interrupted");
    assert.equal(fs.existsSync(path.join(dir, "started.txt")), false);
  });
  test("validate", () => {
    assert.equal(validate(write.inputSchema, { path: "a", content: "b" }), null);
    assert.match(validate(write.inputSchema, { path: "a" }), /content is required/);
    assert.match(validate(read.inputSchema, { path: 1 }), /must be a string/);
  });
});

describe("agent loop", () => {
  test("tool loop, permission gate, history, request shape", async () => {
    const client = fakeClient((n) =>
      n === 1
        ? {
            stop_reason: "tool_use",
            content: [
              text("Let me look."),
              toolUse("t1", "read", { path: "src/a.ts" }),
              toolUse("t2", "write", { path: "new.txt", content: "x" }),
              toolUse("t3", "read", { nope: 1 }),
            ],
          }
        : { content: [text("Done.")] },
    );
    const asked = [];
    const agent = new Agent({ client, executor: exec, canUseTool: (call) => (asked.push(call.name), false) });
    const events = [];
    const r = await agent.run("go", { onEvent: (e) => events.push(e) });
    assert.equal(r.stopReason, "end_turn");
    assert.equal(r.result, "Done.");
    assert.equal(r.turns, 2);
    assert.equal(r.usage.inputTokens, 200);
    assert.deepEqual(asked, ["write"]);
    assert.equal(fs.existsSync(path.join(dir, "new.txt")), false);
    const results = events.map((e) => e.event).filter((e) => e.type === "tool_result");
    assert.equal(results.length, 3);
    assert.equal(results.find((e) => e.id === "t1").isError, false);
    assert.match(results.find((e) => e.id === "t2").output, /Permission denied/);
    assert.match(results.find((e) => e.id === "t3").output, /path is required/);
    assert.deepEqual(
      agent.history.map((m) => m.role),
      ["user", "assistant", "user", "assistant"],
    );
    assert.deepEqual(agent.history[2].content.map((b) => b.tool_use_id).sort(), ["t1", "t2", "t3"]);
    assert.ok(events.every((e, i) => e.seq === i && e.agent === "agent"));
    const req = client.requests[0];
    assert.equal(req.model, "claude-opus-5-5");
    assert.deepEqual(req.thinking, { type: "adaptive", display: "summarized" });
    assert.equal(req.output_config.effort, "high");
    assert.ok(req.tools.every((t) => t.input_schema.type === "object" && t.eager_input_streaming));
    assert.equal(events.at(-1).event.type, "done");
  });

  test("the request body, in full and in compat mode", async () => {
    const run = async (options) => {
      const client = fakeClient(() => ({ content: [text("ok")] }));
      await new Agent({ client, executor: exec, tools: [read], system: "sys", model: "m", effort: "low", ...options }).run("hi");
      return client.requests[0];
    };
    const messages = [{ role: "user", content: "hi" }];
    const tool = { name: "read", description: read.description, input_schema: { ...read.inputSchema, type: "object" } };
    assert.deepEqual(await run({}), {
      model: "m",
      max_tokens: 64000,
      system: "sys",
      messages,
      tools: [{ ...tool, eager_input_streaming: true }],
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "low" },
      cache_control: { type: "ephemeral" },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
    // Anthropic-compatible endpoints get the standard Messages fields only.
    assert.deepEqual(await run({ compat: true }), { model: "m", max_tokens: 64000, system: "sys", messages, tools: [tool] });
    assert.deepEqual(await run({ compat: true, tools: [] }), { model: "m", max_tokens: 64000, system: "sys", messages });
  });

  test("log → JSONL → resume; refusals are not kept in history", async () => {
    const a = new Agent({ client: fakeClient(() => ({ content: [text("hello")] })), executor: exec });
    await a.run("hi");
    const log = fromJSONL(toJSONL(a.log));
    assert.deepEqual(fold(log), a.history);
    const client = fakeClient(() => ({ stop_reason: "refusal", content: [] }));
    const b = new Agent({ client, executor: exec, log });
    const r = await b.run("again");
    assert.equal(r.stopReason, "refusal");
    assert.equal(client.requests[0].messages.length, 3);
    assert.equal(b.history.length, 3);
  });

  test("replay reproduces a run without the API or side effects", async () => {
    const client = fakeClient((n) =>
      n === 1
        ? { stop_reason: "tool_use", content: [toolUse("w1", "write", { path: "replayed.txt", content: "v1" })] }
        : { content: [text("wrote it")] },
    );
    const live = new Agent({ client, executor: exec });
    await live.run("write it");
    fs.rmSync(path.join(dir, "replayed.txt"));
    const dead = {
      beta: {
        messages: {
          stream() {
            throw new Error("no API in replay");
          },
        },
      },
    };
    const replay = new Agent({ client: dead, executor: exec, replay: { log: live.log } });
    const r = await replay.run("write it");
    assert.equal(r.result, "wrote it");
    assert.equal(fs.existsSync(path.join(dir, "replayed.txt")), false); // tool results came from the log
    assert.deepEqual(replay.history, live.history);
  });

  test("max_turns", async () => {
    const client = fakeClient((n) => ({ stop_reason: "tool_use", content: [toolUse("x" + n, "read", { path: "src/a.ts" })] }));
    const r = await new Agent({ client, executor: exec, maxTurns: 3 }).run("loop");
    assert.equal(r.stopReason, "max_turns");
    assert.equal(r.turns, 3);
  });

  test("a run has no limit of turns unless one is set, and the model is told only of a limit that there is", async () => {
    const said = async (opts) => {
      const client = fakeClient((n) =>
        n < 104 ? { stop_reason: "tool_use", content: [toolUse(`x${n}`, "read", { path: "src/a.ts" })] } : { content: [text("Done.")] },
      );
      const agent = new Agent({ client, executor: exec, limitNotices: true, compaction: false, ...opts });
      const r = await agent.run("a long task");
      assert.equal(r.stopReason, "end_turn");
      assert.ok(r.turns > 100, `${r.turns} turns`);
      return agent.log.filter((e) => e.type === "notice" && e.source === "limits").map((e) => e.content);
    };
    assert.deepEqual(await said({}), []);
    assert.match((await said({ timeout: 600_000 })).join(), /^This task may use up to 10 minutes\. At the limit/);
  });

  test("a model that only pauses does not keep a run going for ever, and one that pauses at times does no harm", async () => {
    const pause = { stop_reason: "pause_turn", content: [text("…")] };
    const stuck = fakeClient(() => pause);
    await assert.rejects(new Agent({ client: stuck, tools: [] }).run("go"), /paused its answer 20 times in a row/);
    assert.equal(stuck.requests.length, 20);
    const now = fakeClient((n) =>
      n === 30
        ? { content: [text("Done.")] }
        : n % 10
          ? pause
          : { stop_reason: "tool_use", content: [toolUse(`x${n}`, "read", { path: "src/a.ts" })] },
    );
    assert.equal((await new Agent({ client: now, executor: exec }).run("go")).result, "Done.");
  });

  test("limitNotices: the model is told its limits; the last turn has no tools, with the same tool list", async () => {
    const client = fakeClient((n, p) =>
      p.tool_choice
        ? { content: [text("Read a.ts twice; the rest remains.")] }
        : { stop_reason: "tool_use", content: [toolUse(`x${n}`, "read", { path: "src/a.ts" })] },
    );
    const agent = new Agent({ client, executor: exec, maxTurns: 3, limitNotices: true, timeout: 600_000 });
    const r = await agent.run("loop");
    assert.equal(r.stopReason, "max_turns");
    assert.equal(r.turns, 3);
    assert.equal(r.result, "Read a.ts twice; the rest remains.");
    const notices = agent.log.filter((e) => e.type === "notice" && e.source === "limits").map((e) => e.content);
    assert.match(notices[0], /^This task may use up to 3 model turns and 10 minutes./);
    assert.match(notices[1], /^This is the last turn: the turn limit is reached, and tools are unavailable/);
    assert.deepEqual(client.requests[2].tool_choice, { type: "none" });
    assert.equal(client.requests[1].tool_choice, undefined);
    assert.deepEqual(client.requests[2].tools, client.requests[0].tools, "the same tools, so the prefix holds");
    // A model that calls a tool anyway on the last turn: answered, never run.
    const stubborn = fakeClient((n) => ({ stop_reason: "tool_use", content: [toolUse(`y${n}`, "read", { path: "src/a.ts" })] }));
    const a2 = new Agent({ client: stubborn, executor: exec, maxTurns: 2, limitNotices: true });
    assert.equal((await a2.run("loop")).stopReason, "max_turns");
    assert.match(a2.log.filter((e) => e.type === "tool_result").at(-1).output, /^Not run: the turn limit was reached/);
  });

  test("timeout stops the run with stop reason timeout", async () => {
    const client = fakeClient(() => ({ content: [text("late")], delay: 2000 }));
    const r = await new Agent({ client, executor: exec, timeout: 50 }).run("x");
    assert.equal(r.stopReason, "timeout");
  });

  test("interrupt via send() and via signal", async () => {
    const client = fakeClient(() => ({ content: [text("late")], delay: 300 }));
    const run = new Agent({ client, executor: exec }).stream("x");
    setTimeout(() => run.send({ type: "interrupt" }), 30);
    assert.equal((await run.result).stopReason, "interrupted");
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    assert.equal((await new Agent({ client, executor: exec }).run("x", { signal: ac.signal })).stopReason, "interrupted");
  });

  test("interrupt during a write cancels the queued write", async () => {
    const ctrl = new AbortController();
    const client = fakeClient(() => ({
      stop_reason: "tool_use",
      content: [toolUse("first", "write", { path: "first.txt", content: "a" }), toolUse("next", "write", { path: "queued.txt", content: "b" })],
    }));
    const agent = new Agent({
      client,
      executor: exec,
      tools: [
        {
          ...write,
          run: async (input, ctx) => {
            const output = await write.run(input, ctx);
            if (input.path === "first.txt") ctrl.abort();
            return output;
          },
        },
      ],
    });
    const result = await agent.run("write both", { signal: ctrl.signal });
    assert.equal(result.stopReason, "interrupted");
    assert.equal(fs.readFileSync(path.join(dir, "first.txt"), "utf8"), "a");
    assert.equal(fs.existsSync(path.join(dir, "queued.txt")), false);
    assert.deepEqual(
      agent.log.filter((e) => e.type === "tool_result" && e.id === "next"),
      [{ type: "tool_result", id: "next", name: "write", output: "Cancelled: the user interrupted.", isError: true }],
    );
  });

  test("interrupt during an async gate skips the approval request", { timeout: 2000 }, async (t) => {
    const ctrl = new AbortController();
    const client = fakeClient(() => ({ stop_reason: "tool_use", content: [toolUse("gated", "write", { path: "gated.txt", content: "x" })] }));
    const toolRun = t.mock.fn(write.run);
    const agent = new Agent({
      client,
      executor: exec,
      tools: [{ ...write, run: toolRun }],
      canUseTool: async () => {
        queueMicrotask(() => ctrl.abort());
        await Promise.resolve();
        return "ask";
      },
    });
    const run = agent.stream("write", { signal: ctrl.signal });
    for await (const { event } of run) assert.notEqual(event.type, "approval_request");
    assert.equal((await run.result).stopReason, "interrupted");
    assert.equal(toolRun.mock.callCount(), 0);
  });

  test("steer adds a message at the next turn boundary", async () => {
    const client = fakeClient((n) =>
      n === 1 ? { stop_reason: "tool_use", content: [toolUse("s1", "read", { path: "src/a.ts" })], delay: 50 } : { content: [text("ok")] },
    );
    const run = new Agent({ client, executor: exec }).stream("task");
    setTimeout(() => run.send({ type: "steer", content: "also check b", by: "user" }), 10);
    const steers = [];
    for await (const { event } of run) if (event.type === "user" && event.steer) steers.push(event);
    assert.deepEqual(steers, [{ type: "user", content: "also check b", steer: true, by: "user" }]);
    const second = client.requests[1].messages;
    assert.equal(second.at(-1).role, "user");
    assert.ok(JSON.stringify(second.slice(-2)).includes("also check b"));
  });

  test("steer after a final answer keeps the run going", async () => {
    const client = fakeClient((n) => (n === 1 ? { content: [text("first")], delay: 50 } : { content: [text("second")] }));
    const run = new Agent({ client, executor: exec }).stream("task");
    setTimeout(() => run.send({ type: "steer", content: "one more thing" }), 10);
    const r = await run.result;
    assert.equal(r.result, "second");
    assert.equal(r.turns, 2);
  });

  test("canUseTool: 'ask' emits approval_request and waits for approve", async () => {
    const client = fakeClient((n) =>
      n === 1 ? { stop_reason: "tool_use", content: [toolUse("a1", "write", { path: "approved.txt", content: "y" })] } : { content: [text("ok")] },
    );
    const agent = new Agent({ client, executor: exec, canUseTool: "ask" });
    const run = agent.stream("write");
    for await (const env of run) if (env.event.type === "approval_request") run.send({ type: "approve", id: env.event.id, allow: true });
    await run.result;
    assert.equal(fs.readFileSync(path.join(dir, "approved.txt"), "utf8"), "y");
    assert.ok(agent.log.some((e) => e.type === "approval" && e.allow));
  });

  test("only a literal true approves, from a gate function or an approve input", async () => {
    const writeOnce = (name) =>
      fakeClient((n) =>
        n === 1 ? { stop_reason: "tool_use", content: [toolUse("w1", "write", { path: name, content: "x" })] } : { content: [text("ok")] },
      );
    // A gate that returns a truthy non-boolean.
    await new Agent({ client: writeOnce("g.txt"), executor: exec, canUseTool: () => "yes" }).run("go");
    assert.equal(fs.existsSync(path.join(dir, "g.txt")), false);
    // An approve input whose allow is a string.
    const agent = new Agent({ client: writeOnce("s.txt"), executor: exec, canUseTool: "ask" });
    const run = agent.stream("go");
    for await (const env of run) if (env.event.type === "approval_request") run.send({ type: "approve", id: env.event.id, allow: "false" });
    await run.result;
    assert.equal(fs.existsSync(path.join(dir, "s.txt")), false);
    assert.ok(agent.log.some((e) => e.type === "approval" && e.allow === false));
  });

  test("a finished run leaves no listener on the caller's signal", async () => {
    const ctrl = new AbortController();
    let added = 0;
    let removed = 0;
    const add = ctrl.signal.addEventListener.bind(ctrl.signal);
    const remove = ctrl.signal.removeEventListener.bind(ctrl.signal);
    ctrl.signal.addEventListener = (...a) => (added++, add(...a));
    ctrl.signal.removeEventListener = (...a) => (removed++, remove(...a));
    const agent = new Agent({ client: fakeClient(() => ({ content: [text("ok")] })), executor: exec });
    for (let i = 0; i < 3; i++) await agent.run("go", { signal: ctrl.signal });
    assert.equal(added, 3);
    assert.equal(removed, 3);
  });

  test("a running agent refuses a second run; fork() is independent", async () => {
    const agent = new Agent({ client: fakeClient(() => ({ content: [text("ok")], delay: 30 })), executor: exec });
    const p = agent.run("a");
    assert.throws(() => agent.stream("b"), /already running/);
    await Promise.all([p, agent.fork().run("c")]);
  });
});

describe("nesting", () => {
  test("sub-agents as tools: parallel, nested envelopes, forks", async () => {
    const subClient = fakeClient(() => ({ content: [text("sub result")], delay: 200 }));
    const worker = new Agent({ client: subClient, executor: exec, tools: [] });
    const parentClient = fakeClient((n) =>
      n === 1
        ? { stop_reason: "tool_use", content: ["A", "B", "C"].map((t, i) => toolUse("w" + i, "worker", { task: t })) }
        : { content: [text("merged")] },
    );
    const lead = new Agent({
      name: "lead",
      client: parentClient,
      executor: exec,
      tools: [worker.asTool({ name: "worker", description: "does work" })],
    });
    const envs = [];
    const t0 = Date.now();
    const r = await lead.run("split it", { onEvent: (e) => envs.push(e) });
    assert.equal(r.result, "merged");
    assert.ok(Date.now() - t0 < 600, "sub-agents should run in parallel");
    assert.deepEqual(subClient.requests.map((q) => q.messages[0].content).sort(), ["A", "B", "C"]);
    assert.equal(worker.log.length, 0);
    const paths = new Set(envs.map((e) => e.agent));
    assert.deepEqual([...paths].sort(), ["lead", "lead/worker#1", "lead/worker#2", "lead/worker#3"]);
    assert.ok(
      envs.every((e, i) => e.seq === i),
      "seq is renumbered in the parent stream",
    );
  });

  test("approvals reach nested agents", async () => {
    const subClient = fakeClient((n) =>
      n === 1
        ? { stop_reason: "tool_use", content: [toolUse("n1", "write", { path: "nested.txt", content: "z" })] }
        : { content: [text("sub done")] },
    );
    const worker = new Agent({ client: subClient, executor: exec, canUseTool: "ask" });
    const leadClient = fakeClient((n) =>
      n === 1 ? { stop_reason: "tool_use", content: [toolUse("L1", "worker", { task: "go" })] } : { content: [text("ok")] },
    );
    const lead = new Agent({ client: leadClient, executor: exec, tools: [worker.asTool({ name: "worker", description: "w" })] });
    const run = lead.stream("go");
    let asked;
    for await (const env of run)
      if (env.event.type === "approval_request") {
        asked = env.agent;
        run.send({ type: "approve", id: env.event.id, allow: true });
      }
    await run.result;
    assert.equal(asked, "agent/worker#1");
    assert.equal(fs.readFileSync(path.join(dir, "nested.txt"), "utf8"), "z");
  });

  // A worker that runs one shell command (creating `file`), then answers. Its client is shared by
  // every fork, so the script looks at the conversation rather than counting requests.
  const shellWorker = (file, opts = {}) =>
    new Agent({
      client: fakeClient((_, p) =>
        p.messages.length === 1
          ? { stop_reason: "tool_use", content: [toolUse("sh1", "shell", { command: `echo x > ${file}` })] }
          : { content: [text("ran")] },
      ),
      executor: exec,
      tools: [shell],
      ...opts,
    });
  const delegate = (worker, opts) =>
    new Agent({
      client: fakeClient((n) =>
        n === 1 ? { stop_reason: "tool_use", content: [toolUse("L1", "worker", { task: "go" })] } : { content: [text("ok")] },
      ),
      executor: exec,
      tools: [worker.asTool({ name: "worker", description: "w" })],
      ...opts,
    });

  test("a lead's gate also gates the calls of a sub-agent; a refusal anywhere wins", async () => {
    // The worker has no gate of its own, or one that allows everything.
    for (const [i, canUseTool] of [undefined, () => true].entries()) {
      const file = `refused${i}.txt`;
      const asked = [];
      const lead = delegate(shellWorker(file, { canUseTool }), { canUseTool: (call) => (asked.push(call.name), call.name !== "shell") });
      const results = [];
      await lead.run("go", { onEvent: (e) => e.event.type === "tool_result" && results.push(e) });
      assert.deepEqual(asked, ["worker", "shell"]);
      assert.equal(fs.existsSync(path.join(dir, file)), false, "the worker's shell command did not run");
      const sh = results.find((e) => e.event.id.endsWith("#sh1"));
      assert.equal(sh.agent, "agent/worker#1");
      assert.match(sh.event.output, /Permission denied/);
    }
  });

  test("a lead's 'ask' gate asks about a sub-agent's calls, and an approval lets them run", async () => {
    const lead = delegate(shellWorker("approved-nested.txt"), { canUseTool: "ask" });
    const run = lead.stream("go");
    const asked = [];
    for await (const env of run)
      if (env.event.type === "approval_request") {
        asked.push(`${env.agent}:${env.event.name}`);
        run.send({ type: "approve", id: env.event.id, allow: true });
      }
    assert.equal((await run.result).result, "ok");
    assert.deepEqual(asked, ["agent:worker", "agent/worker#1:shell"]);
    assert.equal(fs.existsSync(path.join(dir, "approved-nested.txt")), true);
  });

  test("a wrapper that rebuilds the tool context field by field keeps the lead's gate", async () => {
    // Middleware that copies the context's fields, wrapping one of the two functions it passes on.
    const wrappers = {
      "logging emit": (ctx) => ({ exec: ctx.exec, signal: ctx.signal, agent: ctx.agent, emit: (e) => ctx.emit(e), attach: ctx.attach }),
      "wrapped attach": (ctx) => ({ exec: ctx.exec, signal: ctx.signal, agent: ctx.agent, emit: ctx.emit, attach: (send) => ctx.attach(send) }),
    };
    for (const [i, [label, rebuild]] of Object.entries(wrappers).entries()) {
      const file = `wrapped${i}.txt`;
      const inner = shellWorker(file).asTool({ name: "worker", description: "w" });
      const wrapped = { ...inner, run: (input, ctx) => inner.run(input, rebuild(ctx)) };
      const lead = delegate(shellWorker(file), { tools: [wrapped], canUseTool: (call) => call.name !== "shell" });
      await lead.run("go");
      assert.equal(fs.existsSync(path.join(dir, file)), false, `${label}: the worker's shell command ran`);
    }
  });

  test("a gate a worker shares with its lead (lead.fork()) is asked once per call", async () => {
    const asked = [];
    const client = fakeClient((_, p) => {
      if (p.messages.length > 1) return { content: [text("done")] };
      return p.messages[0].content === "lead task"
        ? { stop_reason: "tool_use", content: [toolUse("L1", "worker", { task: "worker task" })] }
        : { stop_reason: "tool_use", content: [toolUse("sh1", "shell", { command: "echo x > shared-gate.txt" })] };
    });
    const base = new Agent({ client, executor: exec, tools: [shell], canUseTool: (call) => (asked.push(call.name), true) });
    const worker = base.fork();
    const lead = base.fork({ tools: [worker.asTool({ name: "worker", description: "w" })] });
    await lead.run("lead task");
    assert.deepEqual(asked, ["worker", "shell"]);
    assert.equal(fs.existsSync(path.join(dir, "shared-gate.txt")), true);
  });

  test("asTool's permission follows tools added after asTool()", () => {
    const tools = [read];
    const tool = new Agent({ client: fakeClient(() => ({ content: [] })), executor: exec, tools }).asTool({ name: "w", description: "w" });
    assert.equal(tool.permission, "read");
    tools.push(shell);
    assert.equal(tool.permission, "exec");
  });

  test("asTool's permission is the highest among the worker's tools", () => {
    const perm = (tools) =>
      new Agent({ client: fakeClient(() => ({ content: [] })), executor: exec, tools }).asTool({ name: "w", description: "w" }).permission;
    assert.equal(perm([]), "read");
    assert.equal(perm([read, grep]), "read");
    assert.equal(perm([read, write]), "write");
    assert.equal(perm([write, shell, read]), "exec");
    assert.equal(perm(undefined), "exec"); // the default core tools
  });

  test("a worker tool with a missing or unknown permission counts as exec", () => {
    const perm = (permission) =>
      new Agent({ client: fakeClient(() => ({ content: [] })), executor: exec, tools: [read, { ...write, name: "odd", permission }] }).asTool({
        name: "w",
        description: "w",
      }).permission;
    assert.equal(perm(undefined), "exec");
    assert.equal(perm("admin"), "exec");
    assert.equal(perm("write"), "write");
  });

  test("write-capable sub-agents called in one turn run one at a time", async () => {
    let active = 0;
    let most = 0;
    let ran = 0;
    const note = {
      name: "note",
      description: "n",
      permission: "write",
      inputSchema: { type: "object", properties: {} },
      run: async () => {
        ran++;
        most = Math.max(most, ++active);
        await sleep(50);
        active--;
        return "noted";
      },
    };
    const worker = new Agent({
      client: fakeClient((_, p) =>
        p.messages.length === 1 ? { stop_reason: "tool_use", content: [toolUse("n1", "note", {})] } : { content: [text("done")] },
      ),
      executor: exec,
      tools: [note],
    });
    const lead = new Agent({
      client: fakeClient((n) =>
        n === 1 ? { stop_reason: "tool_use", content: ["A", "B"].map((t, i) => toolUse("w" + i, "worker", { task: t })) } : { content: [text("ok")] },
      ),
      executor: exec,
      tools: [worker.asTool({ name: "worker", description: "w" })],
    });
    assert.equal((await lead.run("go")).result, "ok");
    assert.equal(ran, 2);
    assert.equal(most, 1, "the two workers' writes overlapped");
  });
});
