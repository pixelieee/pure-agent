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

  test("mayChange tools run in order with per-call beforeTools, while spawns-only read tools stay parallel", async () => {
    const order = [];
    let active = 0;
    let maxActive = 0;
    const step = (name, extra = {}) => ({
      name,
      description: "",
      permission: "read",
      ...extra,
      inputSchema: { type: "object" },
      async run() {
        active++;
        maxActive = Math.max(maxActive, active);
        order.push(`start:${name}`);
        await new Promise((r) => setImmediate(r));
        order.push(`end:${name}`);
        active--;
        return "ok";
      },
    });
    const deferredMut = step("mcp_write", { mayChange: true });
    const client = fakeClient((n) =>
      n === 1
        ? {
            stop_reason: "tool_use",
            content: [toolUse("a", "look", {}), toolUse("b", "mutate", {}), toolUse("c", "tool_call", { name: "mcp_write" })],
          }
        : { content: [text("done")] },
    );
    const agent = new Agent({
      client,
      tools: [step("look"), step("mutate", { mayChange: true })],
      deferred: { list: () => [deferredMut], get: (name) => (name === "mcp_write" ? deferredMut : undefined) },
    });
    const beforeTools = (tools) => {
      const results = agent.log.filter((e) => e.type === "tool_result").length;
      order.push(`before:${tools.map((t) => t.name).join(",")}:${results}`);
    };
    await agent.run("go", { beforeTools });
    assert.equal(maxActive, 1, "side-effecting mayChange calls must not overlap");
    assert.deepEqual(order, [
      "before:look:0",
      "start:look",
      "end:look",
      "before:mutate:1",
      "start:mutate",
      "end:mutate",
      "before:mcp_write:2",
      "start:mcp_write",
      "end:mcp_write",
    ]);

    // A beforeTools failure before the second mayChange call keeps the first result and skips the second call.
    const ran = [];
    let calls = 0;
    const failAgent = new Agent({
      client: fakeClient((n) =>
        n === 1 ? { stop_reason: "tool_use", content: [toolUse("a", "mutate", {}), toolUse("b", "mutate", {})] } : { content: [text("done")] },
      ),
      tools: [
        {
          name: "mutate",
          description: "",
          permission: "read",
          mayChange: true,
          inputSchema: { type: "object" },
          run: async () => {
            ran.push("mutate");
            return "ok";
          },
        },
      ],
    });
    await assert.rejects(
      failAgent.run("go", {
        beforeTools: () => {
          if (++calls === 2) throw new Error("disk full");
        },
      }),
      /disk full/,
    );
    assert.deepEqual(ran, ["mutate"]);
    assert.deepEqual(
      failAgent.log.filter((e) => e.type === "tool_result").map((e) => [e.id, e.output.slice(0, 8)]),
      [
        ["a", "ok"],
        ["b", "Not run:"],
      ],
    );

    // Read tools with spawns: true (without mayChange) still run in parallel with one batched beforeTools.
    let release;
    const gate = new Promise((ok) => (release = ok));
    let inFlight = 0;
    let peak = 0;
    const batches = [];
    const spawnAgent = new Agent({
      client: fakeClient((n) =>
        n === 1 ? { stop_reason: "tool_use", content: [toolUse("a", "spawn", {}), toolUse("b", "spawn", {})] } : { content: [text("done")] },
      ),
      tools: [
        {
          name: "spawn",
          description: "",
          permission: "read",
          spawns: true,
          inputSchema: { type: "object" },
          async run() {
            inFlight++;
            peak = Math.max(peak, inFlight);
            if (inFlight === 2) release();
            await gate;
            inFlight--;
            return "ok";
          },
        },
      ],
    });
    await spawnAgent.run("go", {
      beforeTools: (tools) => {
        batches.push(tools.map((t) => t.name));
      },
    });
    assert.equal(peak, 2, "spawns-only read tools should still run in parallel");
    assert.deepEqual(batches, [["spawn", "spawn"]]);
  });

  test("calls that only read run together, before and after one that changes something", async () => {
    const order = [];
    const tool = (name, extra) => ({
      name,
      description: "",
      permission: "read",
      inputSchema: { type: "object" },
      ...extra,
      async run({ id }) {
        order.push(`+${id}`);
        await new Promise((r) => setImmediate(r));
        order.push(`-${id}`);
        return "ok";
      },
    });
    const calls = [
      ["look", 1],
      ["look", 2],
      ["change", 3],
      ["write", 4],
      ["look", 5],
      ["look", 6],
    ];
    const content = calls.map(([name, id]) => toolUse(`c${id}`, name, { id }));
    const agent = new Agent({
      client: fakeClient((n) => (n === 1 ? { stop_reason: "tool_use", content } : { content: [text("done")] })),
      tools: [tool("look"), tool("change", { mayChange: true }), tool("write", { permission: "write" })],
      canUseTool: () => true,
    });
    await agent.run("go", { beforeTools: (tools) => void order.push(tools.map((t) => t.name).join("+")) });
    assert.deepEqual(order, [
      ...["look+look", "+1", "+2", "-1", "-2"],
      ...["change", "+3", "-3"],
      ...["write", "+4", "-4"],
      ...["look+look", "+5", "+6", "-5", "-6"],
    ]);
  });

  test("an interrupt during a call that may change something: the next one does not run, and each has its result", async () => {
    const ran = [];
    let run;
    const change = {
      name: "change",
      description: "",
      permission: "read",
      mayChange: true,
      inputSchema: { type: "object" },
      async run({ id }) {
        ran.push(id);
        run.send({ type: "interrupt" });
        return "ok";
      },
    };
    const agent = new Agent({
      client: fakeClient(() => ({ stop_reason: "tool_use", content: [toolUse("a", "change", { id: 1 }), toolUse("b", "change", { id: 2 })] })),
      tools: [change],
    });
    run = agent.stream("go");
    await run.result;
    assert.deepEqual(ran, [1]);
    assert.deepEqual(
      agent.log.filter((e) => e.type === "tool_result").map((e) => [e.id, e.output.slice(0, 9)]),
      [
        ["a", "ok"],
        ["b", "Cancelled"],
      ],
    );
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
