// Script the provider while running the real agent, tool hooks and event stream.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { ContextOverflowError } from "@pure-agent/ai";
import { Agent } from "@pure-agent/core";
import { EvidenceBoard, TeamSession } from "@pure-agent/team";
import { text, toolUse } from "../../../test/helpers.mjs";

function fixture(script = () => text("done"), run = async () => "raw") {
  const requests = [];
  const provider = {
    name: "fake",
    async sample(req) {
      requests.push({ ...req, messages: structuredClone(req.messages) });
      const block = script(requests.length);
      const usage = { input_tokens: 10, output_tokens: 1 };
      return { id: "m", role: "assistant", content: [block], stop_reason: block.type === "tool_use" ? "tool_use" : "end_turn", usage };
    },
  };
  const tools = [{ name: "check", permission: "read", description: "Check", inputSchema: { type: "object" }, run }];
  const options = { provider, tools, cacheKey: "fixed", system: "test" };
  const session = new TeamSession(options, { remaining: 7 });
  return { options, session, requests };
}

const call = () => toolUse("t1", "check", {});
const once = (n) => (n === 1 ? call() : text("done"));

test("notices wait for tool return and preserve the prefix, result and queue order", async () => {
  let finish;
  const { session, requests } = fixture(
    once,
    (_, ctx) =>
      new Promise((resolve) => {
        ctx.output("running");
        finish = () => resolve(ctx.signal.aborted ? "aborted" : "raw");
      }),
  );
  session.notice("first");
  const run = session.stream("do it");
  const types = [];
  for await (const { event } of run) {
    types.push(event.type);
    if (event.type === "tool_output") {
      session.notice("second");
      assert.equal(requests.length, 1);
      const roles = session.history.map((m) => m.role);
      assert.deepEqual(roles, ["user", "assistant"]);
      finish();
    }
  }
  assert.equal((await run.settled).status, "completed");
  const results = types.filter((t) => ["tool_result", "notice"].includes(t));
  assert.deepEqual(results, ["tool_result", "notice", "notice"]);
  const [before, after] = requests;
  assert.deepEqual(before.messages, [{ role: "user", content: "do it" }]);
  assert.deepEqual(after.messages.slice(0, 1), before.messages);
  assert.deepEqual(after.messages.at(-1).content, [
    { type: "tool_result", tool_use_id: "t1", content: "raw" },
    text('<notice source="team">\nfirst\n</notice>'),
    text('<notice source="team">\nsecond\n</notice>'),
  ]);
});

test("notices survive a tool-free run and follow refused calls", async () => {
  const { session, requests } = fixture((n) => (n === 2 ? toolUse("t1", "missing", {}) : text("done")));
  session.notice("carry");
  await session.stream("first").settled;
  session.notice("after refusal");
  await session.stream("second").settled;
  assert.match(requests[1].messages.at(-1).content.at(-1).text, /carry/);
  assert.match(requests[2].messages.at(-1).content.at(-1).text, /after refusal/);
  const { opts, archived } = handoff();
  await session.retire(opts);
  assert.deepEqual(archived[0][3], []);
});

test("one settlement follows a real retry, overflow compaction and the final response", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { session } = fixture((n) => {
    if (n === 1) return text("previous work ".repeat(500));
    if (n === 2) return call();
    if (n === 3) throw Object.assign(new Error("stream lost"), { retryable: true });
    if (n === 4) throw new ContextOverflowError("fake", "too long", { tokens: 5000, limit: 4000 });
    if (n === 5) return text("## Goal\nCheck\n## Progress\n### Done\n- read\n## Next Steps\n- finish");
    return text("done");
  });
  await session.stream("start").result;
  const run = session.stream("check");
  const events = [];
  run.settled.then((e) => events.push(e.type));
  for await (const { event } of run) {
    if (event.type === "retry") t.mock.timers.tick(500);
    if (event.type === "compaction") assert.equal(event.ok, true, event.error);
    if (["tool_result", "retry", "compaction", "done"].includes(event.type)) events.push(event.type);
  }
  assert.equal((await run.settled).status, "completed");
  assert.deepEqual(events, ["tool_result", "retry", "compaction", "done", "settled"]);
});

test("failure preserves the error and interruption settles as cancelled", async () => {
  const { session } = fixture(() => {
    throw new Error("offline");
  });
  const run = session.stream("check");
  await assert.rejects(run.result, /offline/);
  assert.equal((await run.settled).status, "failed");
  const cancelled = session.stream("check", AbortSignal.abort());
  assert.equal((await cancelled.settled).status, "cancelled");
});

test("a plain agent sends the original requests with no team context", async () => {
  const { options, requests, session } = fixture((n) => once(((n - 1) % 2) + 1));
  session.notice("private");
  await new Agent(options).run("go");
  const baseline = requests.slice();
  assert.deepEqual(baseline[1].messages.at(-1).content, [{ type: "tool_result", tool_use_id: "t1", content: "raw" }]);
  await new TeamSession(options, { remaining: 1 }).stream("go").result;
  assert.deepEqual(requests.slice(2), baseline);
});

function handoff() {
  let now = 0;
  const records = new Map([["r1", { command: "test", output: "ok" }]]);
  const read = (ref) => records.get(ref);
  const board = new EvidenceBoard(read, () => now);
  const lease = board.claim("task", "a", 10);
  board.submit(lease, { ref: "r1", command: "test", excerpt: "ok" });
  const archived = [];
  const archive = async (...args) => archived.push(args);
  const opts = { board, lease, goal: "continue", savePatch: async () => "snapshot", archive };
  const expire = () => {
    now = 10;
  };
  return { opts, archived, records, expire };
}

test("retirement waits for settlement and starts a clean slot with the live balance", async () => {
  const { session, requests } = fixture(once);
  const { opts, archived } = handoff();
  await assert.rejects(session.retire(opts), /current run/);
  const order = [];
  const run = session.stream("old goal");
  run.settled.then(({ status }) => order.push(status));
  const next = session.retire({
    ...opts,
    async savePatch() {
      order.push("save");
      session.budget.remaining -= 2;
      return "snapshot";
    },
  });
  assert.throws(() => session.stream("again"), /retiring/);
  const { session: replacement, input } = await next;
  assert.deepEqual(order, ["completed", "save"]);
  assert.equal(archived[0][0].at(-1).type, "done");
  assert.ok(opts.board.claim("task", "b", 10));
  assert.deepEqual(replacement.history, []);
  assert.equal(replacement.budget, session.budget);
  assert.equal(replacement.budget.remaining, 5);
  assert.deepEqual(input, { goal: "continue", snapshot: "snapshot", refs: ["r1"] });
  await replacement.stream(JSON.stringify(input)).result;
  assert.deepEqual(requests.at(-1).messages, [{ role: "user", content: JSON.stringify(input) }]);
});

test("failed handoff keeps edits, conversation and claim intact", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "team-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "work.txt");
  const { session } = fixture(once, async () => {
    fs.writeFileSync(file, "edited");
    return "saved";
  });
  const { opts, archived, records } = handoff();
  await session.stream("edit").result;
  const before = session.history;
  await assert.rejects(session.retire({ ...opts, savePatch: async () => undefined }), /not saved/);
  const archive = () => Promise.reject(new Error("disk full"));
  await assert.rejects(session.retire({ ...opts, archive }), /disk full/);
  records.clear();
  await assert.rejects(session.retire(opts), /Cannot verify/);
  assert.deepEqual(archived, []);
  assert.deepEqual(session.history, before);
  assert.equal(fs.readFileSync(file, "utf8"), "edited");
  opts.board.release(opts.lease);
});

test("a takeover during patch saving prevents archival under the old claim", async () => {
  const { session } = fixture();
  const { opts, expire, archived } = handoff();
  await session.stream("go").result;
  const savePatch = async () => {
    expire();
    opts.board.claim("task", "b", 10);
    return "snapshot";
  };
  await assert.rejects(session.retire({ ...opts, savePatch }), /stale/);
  assert.deepEqual(archived, []);
});

test("archival keeps outstanding notices and leaves a successor's claim intact", async () => {
  const { session } = fixture();
  const { opts, expire, archived } = handoff();
  session.stream("go");
  session.notice("late");
  let successor;
  const archive = async (...args) => {
    await opts.archive(...args);
    expire();
    successor = opts.board.claim("task", "b", 10);
  };
  const next = await session.retire({ ...opts, archive });
  assert.deepEqual(archived[0][3], ["late"]);
  assert.deepEqual(next.session.history, []);
  assert.throws(() => session.stream("again"), /retiring/);
  opts.board.release(successor);
});

test("no replacement without both work and budget", async () => {
  for (const [goal, remaining] of [
    [undefined, 5],
    ["go", 0],
  ]) {
    const { session } = fixture();
    const { opts, archived } = handoff();
    session.budget.remaining = remaining;
    await session.stream("go").result;
    assert.equal(await session.retire({ ...opts, goal }), undefined);
    assert.equal(archived.length, 1);
    assert.ok(opts.board.claim("task", "b", 10));
  }
});
