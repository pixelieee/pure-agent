// Plain questions and approvals share one readline interface, including during parallel tool calls.
import assert from "node:assert/strict";
import { once } from "node:events";
import { createInterface } from "node:readline/promises";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Agent } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";
import { askOnLine, askQuestionsOnLine } from "../dist/modes/interactive/lines.js";
import { askUserTool } from "../dist/session/ask-user.js";

const question = (id) => ({ header: id, question: `${id}?`, options: [{ label: `${id}1` }, { label: `${id}2` }] });
const call = toolUse("w", "write", { path: "file" });
const tool = { permission: "write" };

function setup(t, terminal = false) {
  const input = new PassThrough();
  const output = new PassThrough();
  const rl = createInterface({ input, output, terminal });
  t.after(() => rl.close());
  let printed = "";
  t.mock.method(console, "log", (line) => {
    printed += line + "\n";
  });
  output.on("data", (chunk) => {
    printed += chunk;
  });
  const stray = [];
  rl.on("line", (line) => stray.push(line));
  const ctx = { renderer: { newline() {} }, lines: { get: () => rl }, allowed: new Set() };
  const { signal } = new AbortController();
  const ask = (id, s = signal) => askQuestionsOnLine(ctx)([question(id)], s);
  const approve = (opts) => askOnLine(ctx)(call, tool, signal, opts);
  return { ctx, input, output, rl, ask, approve, signal, printed: () => printed, stray };
}

for (const terminal of [false, true]) {
  test(`parallel questions take consecutive answers without stray lines (terminal=${terminal}) (#162)`, async (t) => {
    const { ask, input, printed, stray } = setup(t, terminal);
    const a = ask("A");
    const b = ask("B");
    await setImmediate();
    assert.match(printed(), /A\?/);
    assert.doesNotMatch(printed(), /B\?/);
    input.write("2\n");
    await setImmediate();
    assert.match(printed(), /B\?/);
    input.write("1\n");
    assert.deepEqual(await a, { answers: [["A2"]] });
    assert.deepEqual(await b, { answers: [["B1"]] });
    assert.deepEqual(stray, []);
  });

  test(`an approval write error fails the check and releases the next prompt (terminal=${terminal}) (#162)`, async (t) => {
    const { ctx, ask, input, output, rl } = setup(t, terminal);
    const client = fakeClient((n) => (n === 1 ? { stop_reason: "tool_use", content: [call] } : { content: [text("done")] }));
    const write = { ...tool, name: "write", description: "write", inputSchema: { type: "object" }, run: () => assert.fail("ran without approval") };
    const agent = new Agent({ client, tools: [write], canUseTool: askOnLine(ctx), system: "test" });
    let queued;
    t.mock.method(
      output,
      "write",
      () => {
        queued = ask("A");
        throw Object.assign(new Error("write EIO"), { code: "EIO" });
      },
      { times: 1 },
    );
    await agent.run("write");
    const result = agent.log.find((e) => e.type === "tool_result" && e.id === call.id);
    assert.equal(result.output, "Approval check failed.");
    assert.equal(result.isError, true);
    assert.match(rl.getPrompt(), /Answer/);
    input.write("2\n");
    assert.deepEqual(await queued, { answers: [["A2"]] });
  });

  for (const kind of ["question", "approval"]) {
    for (const action of ["EOF", "abort"]) {
      test(`${action} releases a pending ${kind} after output breaks (terminal=${terminal}) (#162)`, async (t) => {
        const { ctx, ask, input, output, printed, rl } = setup(t, terminal);
        const ac = new AbortController();
        const pending = kind === "question" ? ask("A", ac.signal) : askOnLine(ctx)(call, tool, ac.signal);
        const queued = ask("B");
        await setImmediate();
        assert.match(printed(), kind === "question" ? /Answer/ : /Allow\?/);
        const uncaught = t.mock.fn();
        process.on("uncaughtExceptionMonitor", uncaught);
        t.after(() => process.off("uncaughtExceptionMonitor", uncaught));
        const write = t.mock.method(output, "write", () => {
          throw Object.assign(new Error("write EIO"), { code: "EIO" });
        });
        if (action === "EOF") {
          input.end();
          assert.deepEqual(await pending, kind === "question" ? { dismissed: true } : false);
          assert.deepEqual(await queued, { dismissed: true });
        } else {
          ac.abort();
          write.mock.restore();
          await assert.rejects(pending, /interrupted/);
          await setImmediate();
          assert.match(printed(), /B\?/);
          input.write("2\n");
          assert.deepEqual(await queued, { answers: [["B2"]] });
        }
        await setImmediate();
        assert.equal(write.mock.callCount(), 0);
        assert.equal(uncaught.mock.callCount(), 0);
        assert.equal(rl.output, output);
      });
    }
  }

  test(`EOF dismisses active, queued and subsequent questions (terminal=${terminal}) (#162)`, async (t) => {
    const { ask, input, printed, rl, approve } = setup(t, terminal);
    const a = ask("A");
    const b = ask("B");
    await setImmediate();
    assert.match(printed(), /Answer/);
    input.end();
    await once(rl, "close");
    assert.deepEqual(await a, { dismissed: true });
    assert.deepEqual(await b, { dismissed: true });
    const closed = printed();
    assert.doesNotMatch(closed, /B\?/);
    assert.deepEqual(await ask("C"), { dismissed: true });
    assert.equal(await approve(), false);
    assert.equal(printed(), closed);
  });
}

test("closing after one answer dismisses the rest without printing the next question (#162)", async (t) => {
  const { ctx, signal, input, rl, printed } = setup(t);
  const pending = askQuestionsOnLine(ctx)([question("A"), question("B")], signal);
  await setImmediate();
  input.write("1\n");
  rl.close();
  assert.deepEqual(await pending, { dismissed: true });
  assert.doesNotMatch(printed(), /B\?/);
});

test("parallel ask_user results reach the next model turn (#162)", async (t) => {
  const { ctx, input, output } = setup(t);
  const calls = ["A", "B"].map((id) => toolUse(id, "ask_user", { questions: [question(id)] }));
  const client = fakeClient((n) => (n === 1 ? { stop_reason: "tool_use", content: calls } : { content: [text("done")] }));
  const agent = new Agent({ client, tools: [askUserTool], askUser: askQuestionsOnLine(ctx), system: "test" });
  const first = once(output, "data");
  const run = agent.run("choose");
  await first;
  const second = once(output, "data");
  input.write("2\n");
  await second;
  input.write("1\n");
  assert.equal((await run).stopReason, "end_turn");
  const results = client.requests[1].messages.at(-1).content;
  assert.deepEqual(
    results.map((r) => [r.type, r.tool_use_id, r.content]),
    [
      ["tool_result", "A", 'The user answered:\n"A?" → A2'],
      ["tool_result", "B", 'The user answered:\n"B?" → B1'],
    ],
  );
});

test("approvals wait for the entire questionnaire and only ordinary approvals allow always (#162)", async (t) => {
  const { ctx, signal, approve, input, printed } = setup(t);
  const questions = askQuestionsOnLine(ctx)([question("A"), question("B")], signal);
  const protectedCall = approve({ ask: "Protected path" });
  await setImmediate();
  input.write("1\n");
  await setImmediate();
  assert.match(printed(), /B\?/);
  assert.doesNotMatch(printed(), /Protected path|Allow\?/);
  input.write("2\n");
  assert.deepEqual(await questions, { answers: [["A1"], ["B2"]] });
  await setImmediate();
  assert.match(printed(), /Protected path/);
  assert.doesNotMatch(printed(), /a=always/);
  input.write("a\n");
  assert.equal(await protectedCall, false);
  const again = approve({ ask: "Protected path" });
  await setImmediate();
  input.write("always\n");
  assert.equal(await again, false);
  assert.equal(ctx.allowed.size, 0);
  const normal = approve();
  await setImmediate();
  assert.match(printed(), /a=always/);
  input.write("always\n");
  assert.equal(await normal, true);
  assert.ok(ctx.allowed.has(tool.permission));
});

test("aborting a queued question leaves the active reader ahead of later callers (#162)", async (t) => {
  const { ask, input, printed } = setup(t);
  const ac = new AbortController();
  const a = ask("A");
  const b = ask("B", ac.signal);
  ac.abort();
  await assert.rejects(b, /interrupted/);
  const c = ask("C");
  await setImmediate();
  assert.doesNotMatch(printed(), /B\?|C\?/);
  input.write("2\n");
  assert.deepEqual(await a, { answers: [["A2"]] });
  await setImmediate();
  input.write("1\n");
  assert.deepEqual(await c, { answers: [["C1"]] });
  assert.doesNotMatch(printed(), /B\?/);
});

test("aborting an active question releases the next reader (#162)", async (t) => {
  const { ask, input, rl } = setup(t);
  const before = rl.listeners("close");
  const ac = new AbortController();
  const a = ask("A", ac.signal);
  const b = ask("B");
  await setImmediate();
  ac.abort();
  await assert.rejects(a, /interrupted/);
  await setImmediate();
  input.write("1\n");
  assert.deepEqual(await b, { answers: [["B1"]] });
  assert.deepEqual(rl.listeners("close"), before);
});

test("pre-aborted calls never open readline (#162)", async (t) => {
  const ctx = { renderer: { newline() {} }, lines: { get: t.mock.fn() } };
  const signal = AbortSignal.abort();
  await assert.rejects(askQuestionsOnLine(ctx)([question("A")], signal), /interrupted/);
  await assert.rejects(askOnLine(ctx)(call, tool, signal), /interrupted/);
  assert.equal(ctx.lines.get.mock.callCount(), 0);
});

test("a failed question is dismissed without writing to the broken output again (#162)", async (t) => {
  const { output, ask } = setup(t);
  const write = t.mock.method(output, "write", () => {
    throw Object.assign(new Error("write EIO"), { code: "EIO" });
  });
  assert.deepEqual(await ask("A"), { dismissed: true });
  assert.equal(write.mock.callCount(), 1);
});

test("a read-only output preserves the original approval error (#162)", async (t) => {
  const { rl, approve } = setup(t);
  const error = Object.assign(new Error("write EIO"), { code: "EIO" });
  Object.defineProperty(rl, "output", { writable: false });
  t.mock.method(rl, "question", async () => {
    throw error;
  });
  await assert.rejects(approve(), (err) => err === error);
});

test("an approval closed during the call to question is denied (#162)", async (t) => {
  const { rl, approve } = setup(t);
  t.mock.method(rl, "question", async () => {
    throw Object.assign(new Error("closed"), { code: "ERR_USE_AFTER_CLOSE" });
  });
  assert.equal(await approve(), false);
});

test("EOF denies a pending approval (#162)", async (t) => {
  const { approve, input, printed } = setup(t);
  const pending = approve();
  await setImmediate();
  assert.match(printed(), /Allow\?/);
  input.end();
  assert.equal(await pending, false);
});

test('a worker\'s MCP call has no "always" on the line prompt', async (t) => {
  const { ctx, input, printed, signal } = setup(t, false);
  ctx.session = { swarm: { worktreeOf: (name) => (name === "w1" ? "/copy" : undefined) } };
  const asked = askOnLine(ctx)({ ...call, name: "mcp__fx__echo" }, { ...tool, name: "mcp__fx__echo" }, signal, { from: "w1" });
  await setImmediate();
  assert.match(printed(), /worker w1 asks, in its own worktree:/);
  assert.match(printed(), /Allow\? \[y\/N\] /);
  input.write("a\n");
  assert.equal(await asked, false);
  assert.equal(ctx.allowed.size, 0);
});
