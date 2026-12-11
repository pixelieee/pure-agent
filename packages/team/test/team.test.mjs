import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { Agent } from "@pure-agent/core";
import { parallel, pipeline, race, review, team } from "@pure-agent/team";
import { fakeClient, sleep, text } from "../../../test/helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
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

  test("team() gives the lead its members as tools", () => {
    const lead = new Agent({ client: echo(), cwd: tmp(), tools: [] });
    const t = team(lead, [{ name: "researcher", description: "r", agent: lead }]);
    assert.deepEqual(
      t.tools.map((x) => x.name),
      ["researcher"],
    );
  });
});
