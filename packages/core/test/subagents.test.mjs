import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Agent } from "@pure-agent/core";
import { fakeClient, sleep, text, toolUse } from "../../../test/helpers.mjs";

/** A client for sub-agents: first a call to `tool` (if given), then `answer`. */
const childClient = (answer, tool) =>
  fakeClient((_, params) => {
    const last = params.messages.at(-1);
    const afterTool = Array.isArray(last.content) && last.content.some((b) => b.type === "tool_result");
    if (tool && !afterTool) return { stop_reason: "tool_use", content: [toolUse(`w${Math.random()}`, tool, {})] };
    return typeof answer === "function" ? answer() : answer;
  });

/** A parent that calls `name` with each task in one turn, then ends. */
const parentClient = (name, tasks) =>
  fakeClient((n) =>
    n === 1 ? { stop_reason: "tool_use", content: tasks.map((task, i) => toolUse(`c${i}`, name, { task })) } : { content: [text("done")] },
  );

describe("sub-agents", () => {
  test("a sub-agent can't start another: its spawn tools are withheld, and a call is refused", async () => {
    const inner = new Agent({ client: childClient({ content: [text("inner")] }), tools: [], name: "inner" }).asTool({
      name: "inner",
      description: "d",
    });
    let seen;
    const helper = new Agent({
      client: fakeClient((_, params) => {
        seen = params.tools?.map((t) => t.name) ?? [];
        return { content: [text("helped")] };
      }),
      tools: [inner],
    });
    const parent = new Agent({ client: parentClient("helper", ["go"]), tools: [helper.asTool({ name: "helper", description: "d" })] });
    const r = await parent.run("start");
    assert.deepEqual(seen, [], "the sub-agent got no spawn tool");
    assert.equal(r.stopReason, "end_turn");

    // A tool that spawns, called at the limit (as an app might when it builds the tool list itself).
    const deep = new Agent({ client: parentClient("inner", ["x"]), tools: [inner], maxDepth: 0 });
    await deep.run("start");
    const result = deep.log.find((e) => e.type === "tool_result");
    assert.equal(result.isError, true);
    assert.match(result.output, /^Nesting limit reached \(depth 0 of 0\)/);
  });

  test("at most maxConcurrent sub-agents run at once; the others wait", async () => {
    let live = 0;
    let most = 0;
    const wait = {
      name: "wait",
      description: "wait",
      permission: "read",
      inputSchema: { type: "object", properties: {} },
      async run() {
        most = Math.max(most, ++live);
        await sleep(30);
        live--;
        return "ok";
      },
    };
    const worker = new Agent({ client: childClient({ content: [text("w")] }, "wait"), tools: [wait] }).asTool({ name: "worker", description: "d" });
    const parent = new Agent({ client: parentClient("worker", ["1", "2", "3", "4", "5", "6"]), tools: [worker], maxConcurrent: 2 });
    const r = await parent.run("fan out");
    assert.equal(most, 2);
    assert.equal(r.children.length, 6);
  });

  test("results: a stop before the end is an error with the reason first; no text and long text are handled", async () => {
    const answers = [{ content: [text("half done")], stop_reason: "max_tokens" }, { content: [] }, { content: [text("x".repeat(500))] }];
    let i = 0;
    const tool = new Agent({ client: childClient(() => answers[i++]), tools: [], maxResultChars: 200 }).asTool({ name: "w", description: "d" });
    const out = [];
    for (let k = 0; k < 3; k++) {
      const p = new Agent({ client: parentClient("w", ["a"]), tools: [tool] });
      await p.run("go");
      out.push(p.log.find((e) => e.type === "tool_result"));
    }
    assert.equal(out[0].isError, true);
    assert.equal(out[0].output, "The sub-agent stopped before it finished (max_tokens). Its last text:\nhalf done");
    assert.equal(out[1].output, "(The sub-agent returned no text: 0 tool calls, stop: end_turn.)");
    assert.match(out[2].output, /^\[cut: the last 200 of 500 characters; the whole run is under agent\/w#\d+ in the log\]\nx{200}$/);
  });

  test("a sub-agent's usage is added to the caller's, listed per child, with start and end events", async () => {
    const tool = new Agent({ client: childClient({ content: [text("ok")] }), tools: [] }).asTool({ name: "w", description: "d" });
    const parent = new Agent({ client: parentClient("w", ["a"]), tools: [tool] });
    const events = [];
    const r = await parent.run("go", { onEvent: (e) => events.push(e.event.type) });
    // Two parent turns and one child turn, at 100 input tokens each.
    assert.equal(r.usage.inputTokens, 300);
    assert.deepEqual(
      r.children.map((c) => [c.path, c.stopReason, c.usage.inputTokens]),
      [["agent/w#1", "end_turn", 100]],
    );
    assert.ok(events.indexOf("subagent_start") < events.indexOf("subagent_end"));
  });

  test('a sub-agent that fails still ends: subagent_end with "error", listed, and what it spent counted (#147)', async () => {
    const noop = { name: "noop", description: "d", permission: "read", inputSchema: { type: "object", properties: {} }, run: async () => "ok" };
    const child = new Agent({
      client: fakeClient((_, params) => {
        const task = JSON.stringify(params.messages[0].content);
        const afterTool = params.messages.length > 1;
        if (task.includes("fail") && afterTool) throw new Error("provider down");
        if (task.includes("fail")) return { stop_reason: "tool_use", content: [toolUse("n1", "noop", {})] };
        return { content: [text("ok")] };
      }),
      tools: [noop],
    }).asTool({ name: "child", description: "d" });
    const parent = new Agent({ client: parentClient("child", ["fail", "ok"]), tools: [child], maxConcurrent: 1 });
    const events = [];
    const r = await parent.run("go", {
      onEvent: (e) => e.event.type.startsWith("subagent_") && events.push([e.event.path, e.event.type, e.event.stopReason ?? e.event.role]),
    });
    assert.deepEqual(events, [
      ["agent/child#1", "subagent_start", "child"],
      ["agent/child#1", "subagent_end", "error"],
      ["agent/child#2", "subagent_start", "child"],
      ["agent/child#2", "subagent_end", "end_turn"],
    ]);
    assert.deepEqual(
      r.children.map((c) => [c.path, c.stopReason, c.usage.inputTokens, c.error]),
      [
        ["agent/child#1", "error", 100, "provider down"],
        ["agent/child#2", "end_turn", 100, undefined],
      ],
    );
    // Two parent turns, the failed child's one finished turn and the other child's turn, at 100 input tokens each.
    assert.equal(r.usage.inputTokens, 400);
    const failed = parent.log.find((e) => e.type === "tool_result" && e.id === "c0");
    assert.equal(failed.isError, true);
    assert.match(failed.output, /provider down/);
  });
});
