import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { Agent } from "@pure-agent/core";
import { parallel, pipeline, race, review, team } from "@pure-agent/team";
import { fakeClient, text } from "./helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tmp = () => fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pure-test-")));

describe("team", () => {
  const echo = (delay = 0) => fakeClient((_, p) => ({ content: [text(`did: ${p.messages[0].content}`)], delay }));

  test("parallel keeps task order", async () => {
    const a = new Agent({ client: echo(), cwd: tmp(), tools: [] });
    const rs = await parallel(a, ["x", "y", "z"]);
    assert.deepEqual(rs.map((r) => r.result), ["did: x", "did: y", "did: z"]);
  });

  test("pipeline passes results along", async () => {
    const a = new Agent({ client: echo(), cwd: tmp(), tools: [] });
    const rs = await pipeline([{ agent: a, task: (p) => `plan ${p}` }, { agent: a, task: (p) => `build <${p}>` }], "app");
    assert.equal(rs.at(-1).result, "did: build <did: plan app>");
  });

  test("race returns the first finisher and stops the rest", async () => {
    const slow = new Agent({ client: echo(300), cwd: tmp(), tools: [] });
    const fast = new Agent({ client: echo(10), cwd: tmp(), tools: [] });
    const t0 = Date.now();
    const { winner } = await race([slow, fast], "go");
    assert.equal(winner, 1);
    assert.ok(Date.now() - t0 < 250);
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
    assert.deepEqual(t.tools.map((x) => x.name), ["researcher"]);
  });
});
