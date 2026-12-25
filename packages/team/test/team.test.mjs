import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { Agent } from "@pure-agent/core";
import { parallel, pipeline, race, review, team } from "@pure-agent/team";
import { fakeClient, sleep, text } from "../../../test/helpers.mjs";

const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pure-test-")));

describe("team", () => {
  const echo = (delay = 0) => fakeClient((_, p) => ({ content: [text(`did: ${p.messages[0].content}`)], delay }));
  /** A client whose requests record whether their signal was aborted. */
  const watched = (delay, aborted) => {
    const c = echo(delay);
    const stream = c.beta.messages.stream;
    c.beta.messages.stream = (p, o) => (o.signal?.addEventListener("abort", () => aborted.push(p.messages[0].content)), stream(p, o));
    return c;
  };

  test("parallel keeps task order", async () => {
    const a = new Agent({ client: echo(), cwd: tmp(), tools: [] });
    const rs = await parallel(a, ["x", "y", "z"]);
    assert.deepEqual(
      rs.map((r) => r.result),
      ["did: x", "did: y", "did: z"],
    );
  });

  test("pipeline passes results along", async () => {
    const a = new Agent({ client: echo(), cwd: tmp(), tools: [] });
    const rs = await pipeline(
      [
        { agent: a, task: (p) => `plan ${p}` },
        { agent: a, task: (p) => `build <${p}>` },
      ],
      "app",
    );
    assert.equal(rs.at(-1).result, "did: build <did: plan app>");
  });

  test("race returns the first finisher and stops the rest", async () => {
    const aborted = [];
    const slow = new Agent({ client: watched(300, aborted), cwd: tmp(), tools: [] });
    const fast = new Agent({ client: echo(10), cwd: tmp(), tools: [] });
    const events = [];
    const { winner } = await race([slow, fast], "go", { onEvent: (e) => events.push(e.event.type) });
    const atReturn = events.length;
    assert.equal(winner, 1);
    assert.deepEqual(aborted, ["go"], "the slow agent's request was aborted");
    // The stopped run has settled too: nothing more arrives after race returns.
    assert.equal(events.filter((t) => t === "done").length, 2);
    await sleep(50);
    assert.equal(events.length, atReturn);
  });

  test("race with an already-aborted signal starts nothing that finishes", async () => {
    const ctrl = new AbortController();
    ctrl.abort();
    const a = new Agent({ client: echo(20), cwd: tmp(), tools: [] });
    await assert.rejects(race([a, a], "go", { signal: ctrl.signal }));
  });

  test("parallel stops the other tasks when one fails", async () => {
    const aborted = [];
    const c = watched(200, aborted);
    const stream = c.beta.messages.stream;
    c.beta.messages.stream = (p, o) => {
      if (p.messages[0].content === "bad") throw new Error("boom");
      return stream(p, o);
    };
    const a = new Agent({ client: c, cwd: tmp(), tools: [] });
    await assert.rejects(parallel(a, ["bad", "x", "y"]), /boom/);
    assert.deepEqual(aborted.sort(), ["x", "y"]);
  });

  test("pipeline stops after a step that did not finish", async () => {
    const stuck = new Agent({ client: fakeClient(() => ({ content: [text("no")], stop_reason: "refusal" })), cwd: tmp(), tools: [] });
    const a = new Agent({ client: echo(), cwd: tmp(), tools: [] });
    const rs = await pipeline(
      [
        { agent: stuck, task: (p) => p },
        { agent: a, task: (p) => p },
      ],
      "x",
    );
    assert.equal(rs.length, 1);
    assert.equal(rs[0].stopReason, "refusal");
  });

  test("review loops until approved", async () => {
    const worker = new Agent({ client: fakeClient((n) => ({ content: [text(`draft ${n}`)] })), cwd: tmp(), tools: [] });
    const reviewer = new Agent({ client: fakeClient((n) => ({ content: [text(n === 1 ? "add tests" : "APPROVED")] })), cwd: tmp(), tools: [] });
    const r = await review(worker, reviewer, "write it");
    assert.equal(r.approved, true);
    assert.equal(r.rounds, 2);
    assert.equal(r.result.result, "draft 2");
  });

  /** A client that holds each request until the test lets it go, and counts the ones open at once. Like a real one, it sends nothing once aborted. */
  const held = () => {
    const state = { open: 0, most: 0, started: [], waiting: [] };
    const c = echo();
    const stream = c.beta.messages.stream;
    c.beta.messages.stream = (p, o) => {
      o.signal?.throwIfAborted();
      state.started.push(p.messages[0].content);
      state.most = Math.max(state.most, ++state.open);
      const inner = stream(p, o);
      const gate = new Promise((go) => {
        state.waiting.push(go);
        o.signal?.addEventListener("abort", go, { once: true });
      }).then(() => void state.open--);
      return new Proxy(inner, {
        get: (t, k) => {
          if (k === Symbol.asyncIterator)
            return async function* () {
              await gate;
              o.signal?.throwIfAborted();
              yield* t;
            };
          const v = Reflect.get(t, k);
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
    };
    return { client: c, state };
  };
  const until = async (ok) => {
    while (!ok()) await new Promise((r) => setImmediate(r));
  };

  for (const [name, max] of [
    ["4 by default", undefined],
    ["maxConcurrent when given", 2],
  ])
    test(`parallel runs at most ${name} at once and still does every task in order`, async () => {
      const { client, state } = held();
      const a = new Agent({ client, cwd: tmp(), tools: [] });
      const tasks = Array.from({ length: 10 }, (_, i) => `t${i}`);
      const done = parallel(a, tasks, max ? { maxConcurrent: max } : {});
      for (let i = 0; i < tasks.length; i++) {
        await until(() => state.waiting.length);
        state.waiting.shift()();
      }
      assert.deepEqual(
        (await done).map((r) => r.result),
        tasks.map((t) => `did: ${t}`),
      );
      assert.equal(state.most, max ?? 4);
    });

  test("tasks still waiting for a slot make no request once one fails", async () => {
    const { client, state } = held();
    const stream = client.beta.messages.stream;
    client.beta.messages.stream = (p, o) => {
      if (p.messages[0].content === "bad") throw new Error("boom");
      return stream(p, o);
    };
    const a = new Agent({ client, cwd: tmp(), tools: [] });
    await assert.rejects(parallel(a, ["bad", "x", "y", "z"], { maxConcurrent: 2 }), /boom/);
    assert.ok(!state.started.includes("z"), `started ${state.started}`);
  });

  test("race starts at most maxConcurrent agents, and none after a winner", async () => {
    const { client, state } = held();
    const stream = client.beta.messages.stream;
    let asked = 0;
    client.beta.messages.stream = (p, o) => (asked++, stream(p, o));
    const a = new Agent({ client, cwd: tmp(), tools: [] });
    const done = race([a, a, a, a, a], "go", { maxConcurrent: 2 });
    await until(() => state.waiting.length === 2);
    state.waiting.shift()();
    assert.equal((await done).winner, 0);
    assert.deepEqual([state.started.length, asked], [2, 2]);
  });

  test("maxConcurrent must be a whole number of at least 1", async () => {
    const a = new Agent({ client: echo(), cwd: tmp(), tools: [] });
    for (const maxConcurrent of [0, -1, 1.5, NaN]) await assert.rejects(parallel(a, ["x"], { maxConcurrent }), RangeError);
    assert.equal((await parallel(a, ["1", "2", "3", "4", "5"], { maxConcurrent: Infinity })).length, 5);
  });

  test("team() gives the lead its members as tools", () => {
    const lead = new Agent({ client: echo(), cwd: tmp(), tools: [] });
    const t = team(lead, [{ name: "researcher", description: "r", agent: lead }]);
    assert.deepEqual(
      t.tools.map((x) => x.name),
      ["researcher"],
    );
  });
});
