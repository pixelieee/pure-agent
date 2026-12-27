// Which provider and model used tokens, and when, as the log keeps it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent } from "@pure-agent/core";

const usage = { input_tokens: 10, output_tokens: 1 };
const message = (n, content, stop_reason) => ({ id: `m${n}`, type: "message", role: "assistant", model: "big-1", content, stop_reason, usage });
const text = (t) => [{ type: "text", text: t }];
/** Answers with the given messages, in order. */
const provider = (name, ...answers) => ({ name, sample: async () => answers.shift() });
const at = (t) => t.mock.timers.enable({ apis: ["Date"], now: 1_700_000_000_000 });

test("a model turn has its provider and its time, and a replay keeps those of the log", async (t) => {
  at(t);
  const agent = new Agent({ provider: provider("relay", message(1, text("hi"), "end_turn")), tools: [] });
  await agent.run("go");
  const turns = (log) => log.filter((e) => e.type === "model_response").map(({ provider, time }) => ({ provider, time }));
  assert.deepEqual(turns(agent.log), [{ provider: "relay", time: 1_700_000_000_000 }]);
  t.mock.timers.setTime(1_800_000_000_000);
  const again = new Agent({ provider: provider("other"), tools: [], replay: { log: agent.log } });
  await again.run("go");
  assert.deepEqual(again.log, agent.log);
});

test("a sub-agent's usage has the model it ran on", async (t) => {
  at(t);
  const sub = new Agent({ provider: provider("small-host", { ...message(1, text("found"), "end_turn"), model: "small-1" }), tools: [] });
  const call = [{ type: "tool_use", id: "c1", name: "look", input: { task: "find it" } }];
  const lead = new Agent({
    provider: provider("relay", message(1, call, "tool_use"), message(2, text("done"), "end_turn")),
    tools: [sub.asTool({ name: "look", description: "" })],
  });
  const { children } = await lead.run("go");
  assert.equal(children.length, 1);
  const { provider: from, model, time } = children[0];
  assert.deepEqual({ from, model, time }, { from: "small-host", model: "small-1", time: 1_700_000_000_000 });
});

test("a sub-agent that failed has the model of its own last answer, not that of its sub-agent", async (t) => {
  at(t);
  const call = (n, name) => message(n, [{ type: "tool_use", id: `c${n}`, name, input: { task: "find it" } }], "tool_use");
  const inner = new Agent({ provider: provider("inner-host", { ...message(1, text("found"), "end_turn"), model: "inner-1" }), tools: [] });
  const answers = [{ ...call(1, "dig"), model: "small-1" }];
  const sample = async () => answers.shift() ?? Promise.reject(new Error("gone"));
  const sub = new Agent({ provider: { name: "small-host", sample }, tools: [inner.asTool({ name: "dig", description: "" })] });
  const lead = new Agent({
    provider: provider("relay", call(1, "look"), message(2, text("done"), "end_turn")),
    tools: [sub.asTool({ name: "look", description: "" })],
    maxDepth: 2,
  });
  const { children } = await lead.run("go");
  const [child] = children;
  assert.deepEqual([child.stopReason, child.provider, child.model], ["error", "small-host", "small-1"]);
  assert.equal(child.usage.inputTokens, 20, "that of its sub-agent is in it");
});

test("a compaction has the provider and the model that wrote the summary, also when it failed", async (t) => {
  at(t);
  const answers = [
    message(1, text("one"), "end_turn"),
    message(2, text("two"), "end_turn"),
    message(3, text(""), "end_turn"),
    message(4, text(""), "end_turn"),
  ];
  const agent = new Agent({ provider: provider("relay", ...answers), tools: [], compaction: { keepTokens: 1 } });
  await agent.run("first");
  await agent.run("second");
  await assert.rejects(agent.compact(), /the summary was empty/);
  const rec = agent.log.find((e) => e.type === "compaction");
  assert.equal(rec.ok, false);
  assert.deepEqual([rec.provider, rec.model, rec.time], ["relay", "big-1", 1_700_000_000_000]);
});
