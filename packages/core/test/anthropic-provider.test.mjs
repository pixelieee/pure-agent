// The Anthropic provider must send exactly the request the agent sent before providers existed.
// The expected bodies in fixtures/anthropic-requests.json were recorded from main before the move.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { Agent, LocalExecutor } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-anthropic-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
fs.writeFileSync(path.join(dir, "a.txt"), "alpha\n");
const exec = new LocalExecutor(dir);
const fixture = new URL("./fixtures/anthropic-requests.json", import.meta.url);

/** Run a two-turn task (a tool call, then text) and return every request body, as JSON text. */
async function requests(options) {
  const client = fakeClient((n) =>
    n === 1
      ? { stop_reason: "tool_use", content: [text("Reading."), toolUse("toolu_1", "read", { path: "a.txt" })] }
      : { content: [text("It says alpha.")] },
  );
  const seen = [];
  const stream = client.beta.messages.stream;
  client.beta.messages.stream = (params, opts) => (
    seen.push({ params: JSON.stringify(params), opts: Object.keys(opts ?? {}) }), stream(params, opts)
  );
  await new Agent({ client, executor: exec, system: "You are a test.", ...options }).run([{ type: "text", text: "read a.txt" }]);
  return seen;
}

const cases = {
  defaults: {},
  options: { model: "claude-sonnet-5-5", effort: "max", maxTokens: 1234, showThinking: false, fallbacks: false },
  "no tools": { tools: [] },
  compat: { compat: true },
};

describe("anthropic provider", () => {
  test("sends byte-identical request bodies", async () => {
    const got = {};
    for (const [name, options] of Object.entries(cases)) got[name] = await requests(options);
    if (process.env.PURE_RECORD_FIXTURES === "1") fs.writeFileSync(fixture, JSON.stringify(got, null, 2) + "\n");
    const want = JSON.parse(fs.readFileSync(fixture, "utf8"));
    for (const name of Object.keys(cases)) {
      assert.equal(got[name].length, 2, name);
      for (const [i, r] of got[name].entries()) {
        assert.equal(r.params, want[name][i].params, `${name}, request ${i + 1}`);
        assert.deepEqual(r.opts, want[name][i].opts, `${name}, request ${i + 1} options`);
      }
    }
  });

  test("a fork with its own client or compat gets its own provider; otherwise it shares", async () => {
    const calls = (tag, seen) => fakeClient(() => (seen.push(tag), { content: [text("ok")] }));
    const seen = [];
    const lead = new Agent({ client: calls("lead", seen), executor: exec });
    const own = lead.fork({ client: calls("fork", seen) });
    await own.run([{ type: "text", text: "x" }]);
    await lead.fork().run([{ type: "text", text: "x" }]);
    assert.deepEqual(seen, ["fork", "lead"]);
    assert.notEqual(own.provider, lead.provider);
    assert.equal(lead.fork({ model: "m" }).provider, lead.provider);

    const bodies = [];
    const client = fakeClient(() => ({ content: [text("ok")] }));
    const stream = client.beta.messages.stream;
    client.beta.messages.stream = (params, opts) => (bodies.push(params), stream(params, opts));
    await new Agent({ client, executor: exec }).fork({ compat: true }).run([{ type: "text", text: "x" }]);
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].thinking, undefined, "compat leaves out thinking");
    assert.equal(bodies[0].output_config, undefined, "compat leaves out effort");
  });
});
