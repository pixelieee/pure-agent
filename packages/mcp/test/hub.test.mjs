import assert from "node:assert/strict";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Agent } from "@pure-agent/core";
import { McpHub } from "@pure-agent/mcp";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";

const fixture = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "server.mjs");
const server = (extra = {}) => ({ command: process.execPath, args: [fixture], ...extra });
const ctx = () => ({ signal: new AbortController().signal });
const hubs = [];
const hubOf = (...args) => {
  const hub = new McpHub(...args);
  hubs.push(hub);
  return hub;
};
after(() => Promise.all(hubs.map((h) => h.close())));

describe("McpHub over stdio", () => {
  test("close stops every server even when a change listener throws", async () => {
    const hub = hubOf({ first: server(), second: server() });
    await hub.start();
    assert.deepEqual(hub.toolNames("first").slice(0, 2), ["echo", "big"]);
    assert.deepEqual(hub.toolNames("nope"), []);
    const echo = hub.get("mcp__second__echo");
    assert.ok(hub.get("mcp__first__echo") && echo);
    const off = hub.onChange(() => {
      off();
      throw new Error("Listener failed");
    });
    await hub.close();
    const states = hub.status().map((s) => s.state);
    assert.deepEqual(states, ["closed", "closed"]);
    assert.deepEqual(hub.list(), []);
    await assert.rejects(echo.run({}, ctx()), /is closed/);
  });

  test("close finishes within five seconds even if tool discovery stalls", async (t) => {
    const hub = hubOf({ fx: server({ timeouts: { listSec: 30 } }) });
    const listing = new Promise((resolve) => {
      t.mock.method(Client.prototype, "listTools", () => new Promise((release) => resolve(release)));
    });
    const started = hub.start();
    const release = await listing;
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const closing = hub.close();
    t.mock.timers.tick(5000);
    const closed = await Promise.race([closing.then(() => true), new Promise((resolve) => setImmediate(resolve, false))]);
    t.mock.timers.reset();
    release({ tools: [{ name: "echo" }] });
    await started;
    await closing;
    assert.equal(closed, true);
    assert.equal(hub.status()[0].state, "closed");
    assert.equal(hub.status()[0].tools, 0);
    assert.deepEqual(hub.list(), []);
  });

  test("close during start leaves the server closed and its tools unavailable", async () => {
    const hub = hubOf({ fx: server() });
    const started = hub.start();
    await hub.close();
    await started;
    assert.equal(hub.status()[0].state, "closed");
    assert.deepEqual(hub.list(), []);
    assert.equal(hub.get("mcp__fx__echo"), undefined);
    const conn = hub.servers.get("fx");
    await assert.rejects(conn.connect(), /The MCP server fx is closed\./);
    await assert.rejects(conn.call("echo", {}, ctx().signal), /The MCP server fx is closed\./);
  });

  test("close during the first handshake prevents protocol fallback", async (t) => {
    const hub = hubOf({ fx: server({ protocol: "auto" }) });
    let closing;
    const { start } = StdioClientTransport.prototype;
    const starts = t.mock.method(StdioClientTransport.prototype, "start", async function () {
      await start.call(this);
      closing ??= hub.close();
    });
    await hub.start();
    await closing;
    assert.equal(starts.mock.callCount(), 1);
    assert.equal(hub.status()[0].state, "closed");
    assert.equal(hub.status()[0].error, undefined);
  });

  test("close during tool discovery discards the returned list", async (t) => {
    const hub = hubOf({ fx: server() });
    let closing;
    const { listTools } = Client.prototype;
    t.mock.method(Client.prototype, "listTools", async function () {
      const list = await listTools.call(this);
      closing = hub.close();
      return list;
    });
    await hub.start();
    await closing;
    assert.equal(hub.status()[0].state, "closed");
    assert.equal(hub.status()[0].tools, 0);
    assert.equal(hub.status()[0].error, undefined);
  });

  test("lists tools as deferred entries; one failing server never fails the others", async () => {
    const hub = hubOf({ fx: server(), broken: { command: path.join(fixture, "no-such-program") }, off: server({ enabled: false }) });
    await hub.start();
    const names = hub.list().map((e) => e.name);
    assert.ok(names.includes("mcp__fx__echo"));
    assert.ok(names.includes("mcp__fx__dotted_name"));
    assert.deepEqual(hub.list()[0], { name: "mcp__fx__echo", description: "Echo the text", source: "mcp:fx" });
    assert.deepEqual(hub.instructions(), [{ source: "mcp:fx", text: "Fixture guidance." }]);
    const status = Object.fromEntries(hub.status().map((s) => [s.name, s]));
    assert.equal(status.fx.state, "ready");
    assert.equal(status.fx.tools, 9);
    assert.equal(status.broken.state, "failed");
    assert.ok(status.broken.error);
    assert.equal(status.off.state, "disabled");
    assert.equal(hub.get("mcp__fx__echo").permission, "exec", "approval by default");
  });

  test("through an agent: tool_call runs the server's tool; errors, cut output and images come back", async () => {
    const spills = [];
    const hub = hubOf(
      { fx: server({ autoApprove: "readOnly" }) },
      {
        spill: async (t, where) => {
          spills.push([t.length, where]);
          return "/spill/1.txt";
        },
      },
    );
    await hub.start();
    assert.equal(hub.get("mcp__fx__env").permission, "read", "readOnlyHint with autoApprove: readOnly");
    const calls = [
      toolUse("1", "tool_call", { name: "mcp__fx__echo", arguments: { text: "hi" } }),
      toolUse("2", "tool_call", { name: "mcp__fx__fail" }),
      toolUse("3", "tool_call", { name: "mcp__fx__big" }),
      toolUse("4", "tool_call", { name: "mcp__fx__images" }),
    ];
    let turn = 0;
    const agent = new Agent({
      client: fakeClient(() => (++turn === 1 ? { stop_reason: "tool_use", content: calls } : { content: [text("ok")] })),
      tools: [],
      deferred: hub,
    });
    await agent.run("go");
    const out = agent.log.filter((e) => e.type === "tool_result");
    assert.deepEqual(
      out.slice(0, 2).map((e) => [e.name, e.isError, e.output]),
      [
        ["mcp__fx__echo", false, "echo: hi"],
        ["mcp__fx__fail", true, "it broke"],
      ],
    );
    assert.match(out[2].output, /\[output cut: the first 20000 of 25000 characters; all of it is in \/spill\/1\.txt\]$/);
    assert.deepEqual(spills, [[25_000, { server: "fx", tool: "big" }]]);
    assert.equal(out[3].output.filter((b) => b.type === "image").length, 4);
  });

  test("secrets stay out of a server's environment unless its declaration sets them", async () => {
    process.env.PURE_TEST_TOKEN = "secret";
    try {
      const hub = hubOf({ fx: server({ env: { PURE_TEST_VISIBLE: "1" } }) });
      await hub.start();
      const names = (await hub.get("mcp__fx__env").run({}, ctx())).split(",");
      assert.ok(names.includes("PURE_TEST_VISIBLE"));
      assert.ok(!names.includes("PURE_TEST_TOKEN"));
    } finally {
      delete process.env.PURE_TEST_TOKEN;
    }
  });

  test("list_changed updates the list; a crash keeps the last list, and the next call reconnects", async () => {
    const hub = hubOf({ fx: server() });
    await hub.start();
    const changed = new Promise((resolve) => {
      const off = hub.onChange(() => {
        if (hub.get("mcp__fx__extra")) {
          off();
          resolve();
        }
      });
    });
    assert.equal(await hub.get("mcp__fx__grow").run({}, ctx()), "grown");
    await changed;
    assert.equal(hub.list().find((e) => e.name === "mcp__fx__extra").description, "Added later");

    await assert.rejects(hub.get("mcp__fx__crash").run({}, ctx()), /disconnected during the call; it may or may not have run/);
    assert.equal(hub.status()[0].state, "disconnected");
    assert.ok(hub.get("mcp__fx__echo"), "the last good list stays");
    assert.equal(await hub.get("mcp__fx__echo").run({ text: "back" }, ctx()), "echo: back");
    assert.equal(hub.status()[0].state, "ready");
  });

  test("a call past its timeout is cancelled; an interrupted call says so", async () => {
    const hub = hubOf({ fx: server({ timeouts: { callSec: 1 } }) });
    await hub.start();
    await assert.rejects(hub.get("mcp__fx__slow").run({}, ctx()), /did not answer within 1 s; the call was cancelled/);
    const ac = new AbortController();
    const run = hub.get("mcp__fx__slow").run({}, { signal: ac.signal });
    ac.abort();
    await assert.rejects(run, /Cancelled: the user interrupted/);
  });

  test("direct exposure: declared tools leave the deferred list; close stops the server", async () => {
    const hub = hubOf({ fx: server({ exposure: "direct" }) });
    await hub.start();
    const direct = hub.directTools();
    assert.equal(direct.length, 9);
    assert.equal(hub.list().length, 0);
    assert.equal(await direct[0].run({ text: "d" }, ctx()), "echo: d");
    await hub.close();
    assert.equal(hub.status()[0].state, "closed");
    await assert.rejects(direct[0].run({ text: "d" }, ctx()), /no longer available/);
  });
});
