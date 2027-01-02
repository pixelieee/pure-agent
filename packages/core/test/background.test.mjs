// AgentOptions.background: a run takes in reports from work beside it, and does not end while some is going.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Agent, joinBackgrounds } from "@pure-agent/core";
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

  test("says that the agent only waits, but not in the last turn, which no message sent now would be read in", async () => {
    const waits = async (maxTurns) => {
      const bg = work();
      const run = new Agent({ client: fakeClient(() => ({ content: [text("waiting")] })), tools: [], background: bg, maxTurns }).stream("go");
      void bg.isWaiting.then(() => bg.end());
      const seen = [];
      for await (const { event } of run) seen.push(event.type);
      return seen.includes("waiting");
    };
    assert.equal(await waits(2), true);
    assert.equal(await waits(1), false);
  });

  test("stop() that fails, or a blank last report, changes neither a result nor an error", async () => {
    const child = { path: "agent/a", usage, stopReason: "interrupted" };
    for (const [stop, take] of [
      [async () => Promise.reject(new Error("stop broke")), () => undefined],
      [async () => {}, () => ({ content: " ", children: [child] })],
    ]) {
      // take() is also asked before each turn: only the last report is the odd one.
      let stopping = 0;
      const background = () => ({ stop: () => (stopping++, stop()), take: () => (stopping ? take() : undefined), wait: async () => false });
      const ok = new Agent({ client: fakeClient(() => ({ content: [text("answer")] })), tools: [], background: background() });
      assert.equal((await ok.run("go")).result, "answer");
      assert.deepEqual([ok.log.at(-1).type, stopping], ["done", 1]);
      const client = fakeClient(() => {
        throw new Error("bad key");
      });
      stopping = 0;
      const bad = new Agent({ client, tools: [], background: background() });
      await assert.rejects(bad.run("go"), /bad key/);
      assert.match(bad.log.at(-1).message, /bad key/);
    }
  });

  test("an error is logged as one, also when the run is interrupted while its background stops", async () => {
    const ctrl = new AbortController();
    const background = { stop: async () => ctrl.abort(), take: () => undefined, wait: async () => false };
    const client = fakeClient(() => {
      throw new Error("bad key");
    });
    const a = new Agent({ client, tools: [], background });
    await assert.rejects(a.run("go", { signal: ctrl.signal }), /bad key/);
    assert.equal(a.log.at(-1).type, "failure");
  });

  test("background work that ignores its signal, or never stops, does not hold the run for ever", async (t) => {
    const ctrl = new AbortController();
    let waiting;
    const isWaiting = new Promise((r) => (waiting = r));
    let stopping;
    const isStopping = new Promise((r) => (stopping = r));
    const never = new Promise(() => {});
    const background = { stop: () => (stopping(), never), take: () => undefined, wait: () => (waiting(), never) };
    const a = new Agent({ client: fakeClient(() => ({ content: [text("answer")] })), tools: [], background });
    const done = a.run("go", { signal: ctrl.signal });
    await isWaiting;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    ctrl.abort();
    await isStopping;
    t.mock.timers.tick(10_000);
    const r = await done;
    assert.deepEqual([r.result, r.stopReason], ["answer", "interrupted"]);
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

  test("a steer that comes as the run begins to wait does not wait for the work", async () => {
    // Each round is one more step of the microtask queue later, so one of them falls right before the wait.
    for (let steps = 0; steps < 12; steps++) {
      const bg = work();
      const client = fakeClient(() => ({ content: [text("ok")] }));
      const hooks = [{ event: "UserPromptSubmit", run: ({ prompt }) => (prompt === "no" ? { block: "no" } : undefined) }];
      const run = new Agent({ client, tools: [], background: bg, hooks }).stream("go");
      await bg.isWaiting;
      run.send({ type: "steer", content: "no" });
      const events = run[Symbol.asyncIterator]();
      while (!(await events.next()).value.event.block);
      for (let i = 0; i < steps; i++) await undefined;
      run.send({ type: "steer", content: "yes" });
      await new Promise((r) => setImmediate(r));
      await new Promise((r) => setImmediate(r));
      const { length } = client.requests;
      bg.end();
      await run.result;
      assert.equal(length, 2, `${steps} steps after the refusal`);
    }
  });

  test("a message sent in the last turn that the run may take is not taken, as nothing would answer it", async () => {
    let run;
    const users = (agent) => agent.log.filter((e) => e.type === "user").length;
    const send = () => run.send({ type: "steer", content: "one more" });
    const call = [toolUse("t1", "look", {})];
    const look = { name: "look", description: "", permission: "read", inputSchema: { type: "object" }, run: async () => "ok" };
    for (const [content, stop_reason, ends] of [
      [call, "tool_use", "max_turns"],
      [[text("ok")], "end_turn", "end_turn"],
    ]) {
      const agent = new Agent({ client: fakeClient(() => (send(), { content, stop_reason })), tools: [look], maxTurns: 1 });
      run = agent.stream("go");
      assert.equal((await run.result).stopReason, ends);
      assert.equal(users(agent), 1, ends);
    }
    // Also while it waits for work beside it, which the message ends.
    const bg = work();
    const agent = new Agent({ client: fakeClient(() => ({ content: [text("ok")] })), tools: [], background: bg, maxTurns: 1 });
    run = agent.stream("go");
    await bg.isWaiting;
    send();
    assert.equal((await run.result).stopReason, "max_turns");
    assert.equal(users(agent), 1);
  });

  test("an interrupt stops the work: its usage counts for that run, its report goes to the next", async () => {
    const bg = work();
    const agent = new Agent({ client: fakeClient((_n, p) => ({ content: [text(JSON.stringify(p.messages))] })), tools: [], background: bg });
    const run = agent.stream("go");
    await bg.isWaiting;
    run.send({ type: "interrupt" });
    const r = await run.result;
    assert.equal(r.stopReason, "interrupted");
    assert.deepEqual(r.children, [{ path: "agent/a", usage, stopReason: "interrupted" }]);
    assert.equal(r.usage.inputTokens, 100 + 7);
    // Logged, so a conversation resumed from the log has it too.
    assert.deepEqual(
      agent.log.slice(-2).map((e) => e.type),
      ["notice", "done"],
    );
    const resumed = new Agent({ client: fakeClient((_n, p) => ({ content: [text(JSON.stringify(p.messages))] })), tools: [], log: agent.log });
    assert.equal((await resumed.run("and now?")).result.split("was stopped").length, 2);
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

  test("near the time limit the work is stopped, and the last turn sums up with its report", async () => {
    const bg = work();
    const client = fakeClient((n, p) => ({ content: [text(n === 1 ? "waiting" : JSON.stringify(p.messages))] }));
    const r = await new Agent({ client, tools: [], background: bg, limitNotices: true, timeout: 2_000 }).run("go");
    assert.equal(r.stopReason, "timeout");
    assert.match(r.result, /was stopped.*This is the last turn/s);
    assert.equal(bg.stopped, 1);
    assert.equal(r.children.length, 1);
  });

  test("at the turn limit too, and work that does not stop does not take the last turn's time", async () => {
    const bg = work();
    const look = { name: "look", description: "", permission: "read", inputSchema: { type: "object", properties: {} }, run: async () => "seen" };
    const client = fakeClient((n, p) => ({ content: [n === 1 ? toolUse("c1", "look", {}) : text(JSON.stringify(p.messages))] }));
    const r = await new Agent({ client, tools: [look], background: bg, limitNotices: true, maxTurns: 2 }).run("go");
    assert.equal(r.stopReason, "max_turns");
    assert.match(r.result, /was stopped.*This is the last turn/s);
  });

  test("work is stopped early enough for the last turn to keep its time, and only while there is any", async (t) => {
    t.mock.timers.enable({ apis: ["Date"] });
    /** A run of 100 s whose first turn calls a tool that ends at `seconds`; returns what the second turn is sent. */
    const at = async (seconds, background) => {
      const began = Date.now();
      const run = async () => (t.mock.timers.setTime(began + seconds * 1_000), "seen");
      const look = { name: "look", description: "", permission: "read", inputSchema: { type: "object", properties: {} }, run };
      const client = fakeClient((n, p) => ({ content: [n === 1 ? toolUse("c1", "look", {}) : text(JSON.stringify(p.messages))] }));
      const r = await new Agent({ client, tools: [look], background, limitNotices: true, timeout: 100_000 }).run("go");
      return r.result;
    };
    assert.match(await at(80, work()), /was stopped.*This is the last turn.*unavailable\. Reply/s);
    const idle = { active: false, take: () => undefined, wait: async () => false, stop: async () => {} };
    assert.doesNotMatch(await at(80, idle), /This is the last turn/);
    // The last turn is due: nothing is left to wait with.
    let asked = 0;
    const stuck = { ...idle, active: true, stop: async () => (++asked === 1 ? new Promise(() => {}) : undefined) };
    assert.match(await at(90, stuck), /This is the last turn.*Some of the work beside you has not stopped yet/);
    assert.equal(asked, 2);
  });

  test("a steer that comes while the work stops is part of the last turn", async () => {
    let run;
    const background = { ...work(), stop: async () => run.send({ type: "steer", content: "in French" }) };
    const client = fakeClient((_, p) => ({ content: [text(JSON.stringify(p.messages))] }));
    run = new Agent({ client, tools: [], background, limitNotices: true, maxTurns: 1 }).stream("go");
    assert.match((await run.result).result, /in French.*This is the last turn/s);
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

describe("joinBackgrounds", () => {
  test("a run takes in the reports of each, and ends once none is going", async () => {
    const [a, b] = [work(), work()];
    const client = fakeClient((n) => {
      if (n === 2) a.end();
      return { content: [text(`turn ${n}`)] };
    });
    const agent = new Agent({ client, tools: [], background: joinBackgrounds(a, b) });
    const done = agent.run("go");
    await Promise.all([a.isWaiting, b.isWaiting]);
    a.report({ content: "one", source: "a" });
    b.report({ content: "two", source: "b" });
    while (client.requests.length < 2) await new Promise((r) => setImmediate(r));
    b.end();
    assert.equal((await done).stopReason, "end_turn");
    assert.deepEqual(
      agent.log.flatMap((e) => (e.type === "notice" ? [[e.source, e.content]] : [])),
      [
        ["a", "one"],
        ["b", "two"],
      ],
    );
  });

  test("an interrupt stops each of them, also when one fails to stop", async () => {
    const [a, b] = [work(), work()];
    const broken = () => {
      throw new Error("broke at once");
    };
    const failing = { ...a, wait: a.wait, take: a.take, stop: broken };
    const run = new Agent({ client: fakeClient(() => ({ content: [text("ok")] })), tools: [], background: joinBackgrounds(failing, b) }).stream("go");
    await b.isWaiting;
    run.send({ type: "interrupt" });
    assert.equal((await run.result).stopReason, "interrupted");
    assert.equal(b.stopped, 1);
  });

  test("what each says after a compaction is one reminder; with nothing in it there is no work", async () => {
    const quiet = { take: () => undefined, wait: async () => false, stop: async () => {} };
    const says = (content) => ({ ...quiet, remind: () => ({ content, source: "x" }) });
    assert.equal(joinBackgrounds(quiet, quiet).remind(), undefined);
    assert.deepEqual(joinBackgrounds(quiet, says("a")).remind(), { content: "a", source: "x" });
    assert.deepEqual(joinBackgrounds(says("a"), says("b")).remind(), { content: "a\n\nb", source: "background" });
    assert.equal(await joinBackgrounds().wait(new AbortController().signal), false);
  });

  test("a message to the run is told to each that wants to know", () => {
    const quiet = { take: () => undefined, wait: async () => false, stop: async () => {} };
    let told = 0;
    joinBackgrounds({ ...quiet, steered: () => void told++ }, quiet, { ...quiet, steered: () => void told++ }).steered();
    assert.equal(told, 2);
  });
});
