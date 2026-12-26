// Tool call ids of sub-agents (call-ids.ts), with a model API that numbers the calls of each conversation alike.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Agent, fold } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";

const PATHS = ["agent/worker#1", "agent/worker#2"];

/** A lead that starts two sub-agents at once; each calls `look` with its own task as the target, as `call_1_0`. */
function setup(over = {}) {
  const looked = [];
  const requests = [];
  const look = {
    name: "look",
    description: "look",
    permission: "read",
    inputSchema: { type: "object", properties: { at: { type: "string" } }, required: ["at"] },
    run: async ({ at }) => (looked.push(at), `saw ${at}`),
  };
  const client = fakeClient((_, params) => {
    requests.push(structuredClone(params.messages));
    const [first] = params.messages;
    const task = typeof first.content === "string" ? first.content : first.content[0].text;
    return params.messages.length === 1
      ? { stop_reason: "tool_use", content: [toolUse("call_1_0", "look", { at: task })] }
      : { content: [text("ok")] };
  });
  const worker = new Agent({ client, tools: [look] }).asTool({ name: "worker", description: "d" });
  const lead = new Agent({
    client: fakeClient((n) =>
      n === 1
        ? { stop_reason: "tool_use", content: ["a", "b"].map((task, i) => toolUse(`call_1_${i}`, "worker", { task })) }
        : { content: [text("done")] },
    ),
    tools: [worker],
    canUseTool: "ask",
    ...over,
  });
  return { lead, looked, requests };
}

describe("tool call ids of sub-agents", () => {
  test("each answer to an approval is for one call", async () => {
    const hooks = [{ name: "ask", event: "PreToolUse", run: (i) => (i.call.name === "look" ? { ask: "look?" } : undefined) }];
    const { lead, looked } = setup({ hooks });
    const run = lead.stream("go");
    const asked = [];
    const answers = [];
    for await (const { agent, event } of run) {
      if (event.type === "approval") answers.push([agent, event.id, event.allow]);
      // Both wait before either is answered: yes to the first, no to the second.
      if (event.type === "approval_request" && asked.push({ agent, ...event }) === 2)
        asked.forEach((e, i) => run.send({ type: "approve", id: e.id, allow: i === 0 }));
    }
    await run.result;
    assert.deepEqual(asked.map((e) => e.agent).sort(), PATHS);
    assert.deepEqual(looked, [asked[0].input.at]);
    assert.deepEqual(answers, [
      [asked[0].agent, asked[0].id, true],
      [asked[1].agent, asked[1].id, false],
    ]);
  });

  test("events, gates and hooks agree on an id; the model gets the one its API gave", async () => {
    const seen = { hook: new Set(), gate: new Set() };
    const hooks = [
      { name: "ids", event: "PreToolUse", run: (i) => (i.call.name === "look" ? (seen.hook.add(i.call.id), { ask: "look?" }) : undefined) },
      { name: "after", event: "PostToolUse", run: (i) => (i.call.name === "look" ? (seen.hook.add(i.call.id), { context: "noted" }) : undefined) },
    ];
    const { lead, requests } = setup({ hooks, canUseTool: (call) => (seen.gate.add(call.id), true) });
    const events = [];
    await lead.run("go", { onEvent: (e) => events.push(e) });
    const ids = PATHS.map((path) => {
      const own = events.filter((e) => e.agent === path).map((e) => e.event);
      const named = own.filter((e) => ["tool_call", "approval", "tool_result", "hook"].includes(e.type)).map((e) => e.id);
      assert.ok(named.length >= 4);
      assert.equal(new Set(named).size, 1, `one id: ${named}`);
      // Its events still make a conversation: each result belongs to a call.
      const blocks = fold(own.filter((e) => ["user", "model_response", "tool_result"].includes(e.type))).flatMap((m) =>
        Array.isArray(m.content) ? m.content : [],
      );
      assert.equal(blocks.find((b) => b.type === "tool_use").id, named[0]);
      assert.equal(blocks.find((b) => b.type === "tool_result").tool_use_id, named[0]);
      return named[0];
    });
    assert.notEqual(ids[0], ids[1]);
    assert.deepEqual([...seen.hook].sort(), [...ids].sort());
    assert.deepEqual([...seen.gate].sort(), [...ids].sort());
    const sent = requests.flat().flatMap((m) => (Array.isArray(m.content) ? m.content : []));
    assert.deepEqual([...new Set(sent.flatMap((b) => b.id ?? b.tool_use_id ?? []))], ["call_1_0"]);
    // The lead's own calls keep theirs.
    assert.deepEqual(
      events.filter((e) => e.agent === "agent" && e.event.type === "tool_call").map((e) => e.event.id),
      ["call_1_0", "call_1_1"],
    );
  });
});
