// StreamOptions.beforeTools: what an app does before tools run.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Agent } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";

/** What happens, in order, in a run whose first answer makes these calls. */
function setup(calls, options = {}) {
  const seen = [];
  const run = (name) => async () => {
    seen.push(name);
    return "ok";
  };
  const tool = (name, permission) => ({ name, description: "", permission, inputSchema: { type: "object" }, run: run(name) });
  const later = tool("later", "exec");
  const client = fakeClient((n) => (n === 1 ? { stop_reason: "tool_use", content: calls } : { content: [text("done")] }));
  const agent = new Agent({
    client,
    tools: [tool("look", "read"), tool("change", "write")],
    deferred: { list: () => [later], get: (name) => (name === "later" ? later : undefined) },
    ...options,
  });
  const beforeTools = async (tools) => {
    const { log } = agent;
    seen.push(`before ${tools.map((t) => t.name)}: ${log.slice(log.findIndex((e) => e.type === "model_response")).map((e) => e.type)}`);
    await new Promise((r) => setImmediate(r));
    seen.push("ready");
  };
  return { agent, seen, beforeTools };
}

describe("beforeTools", () => {
  test("is awaited before each tool that runs in turn, with every call decided and what came before in the log", async () => {
    const calls = [
      toolUse("a", "look", {}),
      toolUse("b", "change", {}),
      toolUse("c", "none", {}),
      toolUse("d", "tool_call", { name: "later" }),
      toolUse("e", "change", { no: true }),
    ];
    const { agent, seen, beforeTools } = setup(calls, { canUseTool: async (call) => !call.input.no });
    await agent.run("go", { beforeTools });
    const decided = "model_response,approval,tool_result,approval,approval,tool_result";
    assert.deepEqual(seen, [
      `before look: ${decided}`,
      "ready",
      "look",
      `before change: ${decided},tool_result`,
      "ready",
      "change",
      `before later: ${decided},tool_result,tool_result`,
      "ready",
      "later",
    ]);
  });

  test("is awaited once for calls that run together, and not when nothing will run", async () => {
    const reads = setup([toolUse("a", "look", {}), toolUse("b", "look", {})]);
    await reads.agent.run("go", { beforeTools: reads.beforeTools });
    assert.deepEqual(reads.seen, ["before look,look: model_response", "ready", "look", "look"]);
    const denied = setup([toolUse("a", "change", {})], { canUseTool: async () => false });
    await denied.agent.run("go", { beforeTools: denied.beforeTools });
    assert.deepEqual(denied.seen, []);
  });

  test("an interrupt while it is awaited: nothing runs", async () => {
    const { agent, seen } = setup([toolUse("a", "change", {})]);
    const run = agent.stream("go", { beforeTools: () => run.send({ type: "interrupt" }) });
    assert.equal((await run.result).stopReason, "interrupted");
    assert.deepEqual(seen, []);
  });

  test("an interrupt ends the wait for one that never ends, and what it throws later is dropped", async () => {
    const { agent, seen } = setup([toolUse("a", "change", {})]);
    let fail;
    const run = agent.stream("go", {
      beforeTools: () =>
        new Promise((_, reject) => {
          fail = reject;
          run.send({ type: "interrupt" });
        }),
    });
    assert.equal((await run.result).stopReason, "interrupted");
    fail(new Error("late"));
    await new Promise((r) => setImmediate(r));
    assert.deepEqual(seen, []);
    assert.match(agent.log.find((e) => e.type === "tool_result").output, /^Cancelled/);
  });

  test("the timeout ends the wait for one that never ends", async () => {
    const { agent, seen } = setup([toolUse("a", "change", {})], { timeout: 50 });
    assert.equal((await agent.run("go", { beforeTools: () => new Promise(() => {}) })).stopReason, "timeout");
    assert.deepEqual(seen, []);
  });

  test("when it throws, nothing runs, each call has a result, and the conversation can go on", async () => {
    for (const beforeTools of [
      () => {
        throw new Error("disk full");
      },
      async () => Promise.reject(new Error("disk full")),
    ]) {
      const { agent, seen } = setup([toolUse("a", "look", {}), toolUse("b", "change", {})]);
      await assert.rejects(agent.run("go", { beforeTools }), /disk full/);
      assert.deepEqual(seen, []);
      const results = agent.log.filter((e) => e.type === "tool_result");
      assert.deepEqual(
        results.map((e) => [e.id, e.isError, e.output.slice(0, 8)]),
        [
          ["a", true, "Not run:"],
          ["b", true, "Not run:"],
        ],
      );
      assert.equal((await agent.run("again")).result, "done");
    }
  });

  test("when it throws between two calls, the one that ran keeps its result", async () => {
    const { agent, seen } = setup([toolUse("a", "change", {}), toolUse("b", "change", {})]);
    let times = 0;
    const beforeTools = () => {
      if (++times === 2) throw new Error("disk full");
    };
    await assert.rejects(agent.run("go", { beforeTools }), /disk full/);
    assert.deepEqual(seen, ["change"]);
    const results = agent.log.filter((e) => e.type === "tool_result").map((e) => [e.id, e.output.slice(0, 8)]);
    assert.deepEqual(results, [
      ["a", "ok"],
      ["b", "Not run:"],
    ]);
  });

  test("a replay calls it only for the calls that it makes itself", async () => {
    const first = setup([toolUse("a", "change", {})]);
    await first.agent.run("go");
    const again = (tools) => setup([], { replay: { log: first.agent.log, tools } });
    const shown = again("replay");
    await shown.agent.run("go", { beforeTools: shown.beforeTools });
    assert.deepEqual(shown.seen, []);
    const made = again("execute");
    await made.agent.run("go", { beforeTools: made.beforeTools });
    assert.deepEqual(made.seen, ["before change: model_response", "ready", "change"]);
  });
});
