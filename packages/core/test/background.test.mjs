// AgentOptions.background: a run takes in reports from work beside it, and does not end while some is going.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Agent } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";

/** Background work the test drives: report() adds a report, end() says nothing is going any more. */
function work() {
  const reports = [];
  let live = true;
  let changed = () => {};
  let stopped = 0;
  let waiting;
  const isWaiting = new Promise((r) => (waiting = r));
  return {
    isWaiting,
    report: (r) => (reports.push(r), changed()),
    end: () => ((live = false), changed()),
    take: () => reports.shift(),
    get stopped() {
      return stopped;
    },
    /** As a worker does: it is still going when the run ends, and reports once it has stopped. */
    async stop() {
      if (!live) return;
      stopped++;
      live = false;
      await new Promise((r) => setImmediate(r));
      reports.push({ content: "was stopped", children: [{ path: "agent/a", usage, stopReason: "interrupted" }] });
    },
    async wait(signal) {
      waiting();
      while (!reports.length && live && !signal.aborted)
        await new Promise((r) => {
          changed = r;
          signal.addEventListener("abort", r, { once: true });
        });
      return reports.length > 0;
    },
  };
}
const usage = { inputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 };
const last = (p) => JSON.stringify(p.messages.at(-1));

describe("background work", () => {
  test("a finished turn waits for a report, which reaches the model as a notice; the run ends once nothing is going", async () => {
    const bg = work();
    const client = fakeClient((n, p) => {
      if (n === 2) bg.end();
      return { content: [text(n === 1 ? "waiting" : `got ${/found it/.test(last(p))}`)] };
    });
    const stops = [];
    const hooks = [{ event: "Stop", run: (i) => void stops.push(i.lastMessage) }];
    const done = new Agent({ client, tools: [], background: bg, hooks }).run("go");
    await bg.isWaiting;
    assert.deepEqual(stops, [], "Stop hooks fire at the end, not at each wait");
    bg.report({ content: "found it", source: "workers", children: [{ path: "agent/a", usage, stopReason: "end_turn" }] });
    const r = await done;
    assert.equal(r.result, "got true");
    assert.equal(r.stopReason, "end_turn");
    assert.deepEqual(r.children, [{ path: "agent/a", usage, stopReason: "end_turn" }]);
    assert.equal(r.usage.inputTokens, 2 * 100 + 7);
    assert.deepEqual(stops, ["got true"]);
  });

  test("a report that comes in mid-run goes with the next turn", async () => {
    const bg = work();
    bg.end();
    const tool = {
      name: "t",
      description: "",
      permission: "read",
      inputSchema: { type: "object" },
      run: async () => (bg.report({ content: "early" }), "ok"),
    };
    const client = fakeClient((n, p) => (n === 1 ? { stop_reason: "tool_use", content: [toolUse("a", "t", {})] } : { content: [text(last(p))] }));
    const r = await new Agent({ client, tools: [tool], background: bg }).run("go");
    assert.match(r.result, /early/);
    assert.equal(client.requests.length, 2);
  });

  test("a steer wakes a waiting run", async () => {
    const bg = work();
    const client = fakeClient((n, p) => {
      if (n === 2) bg.end();
      return { content: [text(last(p))] };
    });
    const run = new Agent({ client, tools: [], background: bg }).stream("go");
    await bg.isWaiting;
    run.send({ type: "steer", content: "never mind" });
    assert.match((await run.result).result, /never mind/);
  });

  test("an interrupt stops the work: its usage counts for that run, its report goes to the next", async () => {
    const bg = work();
    const agent = new Agent({ client: fakeClient((_n, p) => ({ content: [text(last(p))] })), tools: [], background: bg });
    const run = agent.stream("go");
    await bg.isWaiting;
    run.send({ type: "interrupt" });
    const r = await run.result;
    assert.equal(r.stopReason, "interrupted");
    assert.deepEqual(r.children, [{ path: "agent/a", usage, stopReason: "interrupted" }]);
    assert.equal(r.usage.inputTokens, 100 + 7);
    const next = await agent.run("and now?");
    assert.match(next.result, /was stopped/);
    assert.equal(next.children, undefined);
  });

  test("a run that fails stops the work too", async () => {
    const bg = work();
    const client = fakeClient(() => {
      throw Object.assign(new Error("bad key"), { status: 401 });
    });
    await assert.rejects(new Agent({ client, tools: [], background: bg }).run("go"), /bad key/);
    assert.equal(bg.stopped, 1);
  });

  test("with an output schema, the run waits for the work before it asks for the answer", async () => {
    const bg = work();
    const client = fakeClient((n, p) => {
      if (n === 1) return { content: [text("waiting")] };
      bg.end();
      if (n === 2) return { content: [text("have it")] };
      assert.match(last(p), /calling `structured_output`/);
      return { stop_reason: "tool_use", content: [toolUse("a", "structured_output", { n: 1 })] };
    });
    const output = { schema: { type: "object", properties: { n: { type: "number" } }, required: ["n"] } };
    const done = new Agent({ client, tools: [], background: bg, output }).run("go");
    await bg.isWaiting;
    bg.report({ content: "found it" });
    const r = await done;
    assert.deepEqual([r.stopReason, r.structured, client.requests.length], ["end_turn", { n: 1 }, 3]);
  });

  test("near the time limit the wait ends, and the last turn sums up", async () => {
    const bg = work();
    const client = fakeClient((n, p) => ({ content: [text(n === 1 ? "waiting" : last(p))] }));
    const r = await new Agent({ client, tools: [], background: bg, limitNotices: true, timeout: 2_000 }).run("go");
    assert.equal(r.stopReason, "timeout");
    assert.match(r.result, /This is the last turn/);
    assert.equal(bg.stopped, 1);
  });

  test("work whose wait rejects when it is woken does not fail the run", async () => {
    const bg = work();
    const wait = bg.wait;
    bg.wait = async (signal) => {
      const more = await wait(signal);
      signal.throwIfAborted();
      return more;
    };
    const client = fakeClient((n, p) => {
      if (n === 2) bg.end();
      return { content: [text(last(p))] };
    });
    const run = new Agent({ client, tools: [], background: bg }).stream("go");
    await bg.isWaiting;
    run.send({ type: "steer", content: "never mind" });
    assert.match((await run.result).result, /never mind/);
  });

  test("a fork leaves the work to the conversation it reports to; continueWith keeps it", async () => {
    const bg = work();
    bg.report({ content: "for the lead" });
    bg.end();
    const lead = new Agent({ client: fakeClient((_n, p) => ({ content: [text(last(p))] })), tools: [], background: bg });
    assert.doesNotMatch((await lead.fork().run("review")).result, /for the lead/);
    assert.match((await lead.continueWith().run("go")).result, /for the lead/);
  });

  test("a sub-agent does not wait for its caller's background work", async () => {
    const bg = work();
    const client = fakeClient((n) =>
      n === 1 ? { stop_reason: "tool_use", content: [toolUse("a", "sub", { task: "x" })] } : { content: [text("ok")] },
    );
    const child = new Agent({ client, tools: [], background: bg });
    const run = new Agent({ client, background: bg, tools: [child.asTool({ name: "sub", description: "" })] }).stream("go");
    await bg.isWaiting;
    assert.equal(client.requests.length, 3, "the sub-agent finished, and the lead had its turn after it");
    bg.end();
    assert.equal((await run.result).stopReason, "end_turn");
  });
});
