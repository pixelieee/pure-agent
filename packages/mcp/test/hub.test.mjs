import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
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
const webs = [];
after(async () => {
  await Promise.all(hubs.map((h) => h.close()));
  await Promise.all(webs.map((w) => w.close()));
});

/** An HTTP server with sessions, as in the 2025 specification. `refusal` answers an unknown one. */
async function webServer(refusal = [404, "Session not found"]) {
  const sessions = new Set();
  const calls = [];
  const web = { calls, sessions };
  let count = 0;
  const http = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      if (req.method !== "POST") return void res.writeHead(405).end();
      const { id, method, params } = JSON.parse(body);
      const reply = (result, headers = {}) =>
        void res.writeHead(200, { "content-type": "application/json", ...headers }).end(JSON.stringify({ jsonrpc: "2.0", id, result }));
      if (method === "initialize") {
        if (web.hold) return void web.hold(); // no answer
        const session = `s${++count}`;
        sessions.add(session);
        const about = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "web", version: "1" } };
        return reply(about, { "mcp-session-id": session });
      }
      const session = req.headers["mcp-session-id"];
      if (!sessions.has(session)) return void res.writeHead(refusal[0]).end(refusal[1]);
      if (id === undefined) return void res.writeHead(202).end();
      if (method === "tools/list") return reply({ tools: [{ name: "add", inputSchema: { type: "object" } }] });
      if (method === "ping") return reply({});
      calls.push([session, params.arguments.n]);
      if (web.answer) return void res.writeHead(web.answer[0]).end(web.answer[1]);
      if (params.arguments.n === "drop") return void req.socket.destroy();
      reply({ content: [{ type: "text", text: String(params.arguments.n) }] });
    });
  });
  await new Promise((ok) => http.listen(0, "127.0.0.1", ok));
  const { port } = http.address();
  const close = () => new Promise((ok) => (http.close(ok), http.closeAllConnections()));
  Object.assign(web, { url: `http://127.0.0.1:${port}/mcp`, close });
  webs.push(web);
  return web;
}

describe("McpHub over HTTP", () => {
  test("a server that lost its sessions gets the call once more in a new one, also when several calls find out together", async () => {
    for (const refusal of [undefined, [400, "Bad Request: No valid session ID provided"]]) {
      const web = await webServer(refusal);
      const hub = hubOf({ web: { url: web.url, protocol: "legacy" } });
      await hub.start();
      const add = (n) => hub.get("mcp__web__add").run({ n }, ctx());
      assert.equal(await add(1), "1");
      web.sessions.clear();
      assert.deepEqual(await Promise.all([add(2), add(3)]), ["2", "3"]);
      assert.deepEqual(web.calls.map(([, n]) => n).sort(), [1, 2, 3], "none ran twice");
      assert.equal(new Set(web.calls.slice(1).map(([session]) => session)).size, 1, "in one new session");
      assert.equal(hub.status()[0].state, "ready");
    }
  });

  test("a call that the tool itself fails is not sent again, whatever words it fails with", async () => {
    const web = await webServer();
    const hub = hubOf({ web: { url: web.url, protocol: "legacy" } });
    await hub.start();
    const add = hub.get("mcp__web__add");
    for (const answer of [
      [404, "no such issue"],
      [404, "Session not found"],
      [400, "the browser session of this tool has ended"],
    ]) {
      web.answer = answer;
      web.calls.length = 0;
      await assert.rejects(add.run({ n: 1 }, ctx()), new RegExp(`web returned an error: .*${answer[1]}`));
      assert.equal(web.calls.length, 1);
      assert.equal(hub.status()[0].state, "ready");
    }
  });

  test("while a server connects again its tools stay listed, and an interrupt ends a call that waits for it", async () => {
    const web = await webServer();
    const hub = hubOf({ web: { url: web.url, protocol: "legacy" } });
    await hub.start();
    const held = new Promise((resolve) => (web.hold = resolve));
    web.sessions.clear();
    const user = new AbortController();
    const call = hub.get("mcp__web__add").run({ n: 1 }, { ...ctx(), signal: user.signal });
    await held;
    assert.equal(hub.status()[0].state, "connecting");
    assert.deepEqual(
      hub.list().map((t) => t.name),
      ["mcp__web__add"],
    );
    assert.ok(hub.get("mcp__web__add"));
    assert.deepEqual(hub.unavailable(), []);
    user.abort();
    await assert.rejects(call, /Cancelled: the user interrupted/);
    assert.deepEqual(web.calls, []);
  });

  test("a server that refuses the new session too gives its error", async () => {
    const web = await webServer();
    const hub = hubOf({ web: { url: web.url, protocol: "legacy" } });
    await hub.start();
    const add = hub.get("mcp__web__add");
    web.sessions.has = () => false;
    await assert.rejects(add.run({ n: 1 }, ctx()), /The MCP server web is unavailable: .*Session not found/);
    assert.deepEqual(web.calls, []);
  });

  test("a call that found no connection says whether it can have run, and the next one connects again", async (t) => {
    const web = await webServer();
    const hub = hubOf({ web: { url: web.url, protocol: "legacy" } });
    await hub.start();
    const add = (n) => hub.get("mcp__web__add").run({ n }, ctx());
    await assert.rejects(add("drop"), /may or may not have run\. Check before calling it again/);
    assert.equal(hub.status()[0].state, "disconnected");
    assert.ok(hub.status()[0].error);
    assert.equal(await add(1), "1");
    assert.equal(hub.status()[0].error, undefined);
    const refused = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" }) });
    const fetch = t.mock.method(globalThis, "fetch", () => Promise.reject(refused));
    await assert.rejects(add(2), /web failed \(connect refused\); the call did not reach it\. The next call connects again/);
    assert.equal(hub.status()[0].state, "disconnected");
    fetch.mock.restore();
    assert.equal(await add(3), "3");
    // A name with two addresses: an error for each, and none of its own.
    const each = ["connect ECONNREFUSED ::1:1", "connect ECONNREFUSED 127.0.0.1:1"].map((m) =>
      Object.assign(new Error(m), { code: "ECONNREFUSED", syscall: "connect" }),
    );
    const both = Object.assign(new TypeError("fetch failed"), { cause: Object.assign(new AggregateError(each), { code: "ECONNREFUSED" }) });
    const again = t.mock.method(globalThis, "fetch", () => Promise.reject(both));
    await assert.rejects(add(4), /web failed \(connect ECONNREFUSED ::1:1\); the call did not reach it\./);
    again.mock.restore();
    assert.deepEqual(
      web.calls.map(([, n]) => n),
      ["drop", 1, 3],
    );
  });
});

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
    const started = hub.start();
    assert.deepEqual(
      hub.unavailable().map((s) => [s.source, s.reason]),
      ["mcp:fx", "mcp:broken"].map((source) => [source, "still connecting; its tools will be announced"]),
    );
    await started;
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
    const none = hub.unavailable();
    assert.equal(none.length, 1);
    assert.equal(none[0].source, "mcp:broken");
    assert.ok(none[0].reason.startsWith("did not start; ") && none[0].reason.endsWith(status.broken.error), none[0].reason);
    assert.equal(hub.get("mcp__fx__echo").permission, "exec", "approval by default");
  });

  test("after a failure a call waits, and a reconnect the user asks for does not", async () => {
    const cwd = mkdtempSync(path.join(tmpdir(), "pure-mcp-"));
    const script = `if (!require("fs").existsSync("ok")) process.exit(1); import(${JSON.stringify(pathToFileURL(fixture).href)})`;
    const hub = hubOf({ fx: { command: process.execPath, args: ["-e", script], cwd } });
    await hub.start();
    assert.equal(hub.status()[0].state, "failed");
    for (let i = 0; i < 6; i++) await assert.rejects(hub.reconnect("fx"), /is unavailable: /, "tried, however often it has failed");
    writeFileSync(path.join(cwd, "ok"), "");
    await hub.enable("fx");
    assert.equal(hub.status()[0].state, "ready");
    await assert.rejects(hub.get("mcp__fx__crash").run({}, ctx()), /disconnected/);
    assert.equal(await hub.get("mcp__fx__echo").run({ text: "back" }, ctx()), "echo: back", "the failures before it was ready no longer count");
  });

  test("an error does not repeat the declaration's own values", async () => {
    const env = { MODE: "fast", APP_KEY: 'k-"quoted"' };
    const script = `console.error("x".repeat(3000) + "\\n" + JSON.stringify([process.argv.slice(1), process.env.APP_KEY]), process.env.APP_KEY); process.exit(1)`;
    const hub = hubOf({ fx: { command: process.execPath, args: ["-e", script, "key-one", "--k=key-two"], env } });
    await hub.start();
    const { error } = hub.status()[0];
    assert.match(error, /\[\["<args\[2\]>","<args\[3\]>"\],"<env\.APP_KEY>"\] <env\.APP_KEY>/);
    await assert.rejects(hub.reconnect("fx"), (err) => !/key-|quoted/.test(err.message));
  });

  test("nor does one over HTTP, where the server repeats what it was sent", async () => {
    const http = createServer((req, res) => res.writeHead(401).end(`no: ${req.url} ${req.headers.authorization} ${req.headers["x-key"]}`));
    await new Promise((ok) => http.listen(0, "127.0.0.1", ok));
    const { port } = http.address();
    const headers = { Authorization: "Bearer token-one", "X-Key": "token-two" };
    const hub = hubOf({
      fx: { url: `http://127.0.0.1:${port}/mcp?key=token%2Dthree`, headers },
      login: { url: `http://me-myself:token-four@127.0.0.1:${port}/mcp` },
    });
    await hub.start();
    http.close();
    const [fx, login] = hub.status().map((s) => s.error);
    assert.match(fx, /<url query> <headers\.Authorization> <headers\.X-Key>/);
    assert.match(login, /<url login>/);
    assert.doesNotMatch(fx + login, /token|myself/);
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
    const all = hubOf({ fx: server({ autoApprove: "all" }) });
    await all.start();
    const may = (h, name) => [h.get(name).permission, h.get(name).mayChange];
    assert.deepEqual(may(all, "mcp__fx__echo"), ["read", true], "runs without asking, and may change something");
    assert.deepEqual(may(all, "mcp__fx__env"), ["read", undefined], "readOnlyHint");
    assert.deepEqual(may(hub, "mcp__fx__env"), ["read", undefined]);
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

describe("McpHub.replace", () => {
  const states = (hub) => Object.fromEntries(hub.status().map((s) => [s.name, s.state]));

  test("closes what is gone, off or changed, starts what is new or on, and leaves the rest alone", async () => {
    const env = { A: "1" };
    const hub = hubOf({ same: server({ env }), gone: server(), changed: server(), off: server(), on: server({ enabled: false }) });
    await hub.start();
    const before = new Map(hub.servers);
    const next = { fresh: server(), on: server(), off: server({ enabled: false }), changed: server({ env }), same: server({ env }) };
    const { closed, done } = hub.replace(next);
    assert.deepEqual(closed.sort(), ["changed", "gone", "off", "on"]);
    assert.deepEqual(states(hub), { fresh: "connecting", on: "connecting", off: "disabled", changed: "connecting", same: "ready" });
    assert.deepEqual([...new Set(hub.list().map((t) => t.source))], ["mcp:same"], "at once");
    await done;
    assert.deepEqual(states(hub), { fresh: "ready", on: "ready", off: "disabled", changed: "ready", same: "ready" });
    assert.equal(hub.servers.get("same"), before.get("same"), "the same connection");
    assert.equal(before.get("gone").state, "closed");
  });

  test("one that was declared off and then enabled is on: only turning it off closes it", async () => {
    const hub = hubOf({ fx: server({ enabled: false }) }, { scopes: { fx: "project" } });
    await hub.enable("fx");
    assert.deepEqual(hub.replace({ fx: server() }, { scopes: { fx: "project" } }).closed, []);
    assert.deepEqual(hub.replace({ fx: server() }, { scopes: { fx: "user" } }).closed, ["fx"], "from another file it is another server");
    const { closed, done } = hub.replace({ fx: server({ enabled: false }) });
    assert.deepEqual([closed, states(hub)], [["fx"], { fx: "disabled" }]);
    await done;
  });

  test("a new process starts once the one it replaces has ended", async (t) => {
    const hub = hubOf({ fx: server() });
    await hub.start();
    const steps = [];
    const { start, close } = StdioClientTransport.prototype;
    t.mock.method(StdioClientTransport.prototype, "start", async function () {
      steps.push("start");
      await start.call(this);
    });
    t.mock.method(StdioClientTransport.prototype, "close", async function () {
      await close.call(this);
      steps.push("closed");
    });
    await hub.replace({ fx: server({ env: { A: "1" } }) }).done;
    assert.deepEqual(steps.slice(0, 2), ["closed", "start"]);
  });

  test("nor when it is replaced again before the first one has ended", async (t) => {
    const hub = hubOf({ fx: server() });
    await hub.start();
    const steps = [];
    let end;
    const mayEnd = new Promise((resolve) => (end = resolve));
    t.after(() => end()); // also when it fails
    const { start, close } = StdioClientTransport.prototype;
    t.mock.method(StdioClientTransport.prototype, "start", async function () {
      steps.push("start");
      await start.call(this);
    });
    t.mock.method(StdioClientTransport.prototype, "close", async function () {
      await mayEnd;
      await close.call(this);
      steps.push("closed");
    });
    hub.replace({ fx: server({ env: { A: "1" } }) });
    hub.replace({ fx: server({ env: { A: "2" } }) });
    for (let i = 0; i < 20; i++) await new Promise(setImmediate);
    assert.deepEqual(steps, []);
    end();
    await hub.ready(60_000);
    assert.deepEqual(steps.slice(0, 2), ["closed", "start"]);
    assert.equal(hub.status()[0].state, "ready");
  });

  test("reconnect() waits for the server it replaces to end and starts it once", async (t) => {
    const hub = hubOf({ fx: server() });
    await hub.start();
    const steps = [];
    let end;
    const mayEnd = new Promise((resolve) => (end = resolve));
    t.after(() => end());
    const { start, close } = StdioClientTransport.prototype;
    t.mock.method(StdioClientTransport.prototype, "start", async function () {
      steps.push("start");
      await start.call(this);
    });
    t.mock.method(StdioClientTransport.prototype, "close", async function () {
      await mayEnd;
      await close.call(this);
      steps.push("closed");
    });
    const { done } = hub.replace({ fx: server({ env: { A: "1" } }) });
    const reconnected = hub.reconnect("fx");
    for (let i = 0; i < 20; i++) await new Promise(setImmediate);
    assert.deepEqual(steps, [], "replacement must not start before old server closes");
    end();
    await Promise.all([done, reconnected]);
    assert.deepEqual(steps, ["closed", "start"], "replacement starts once after old server closes");
    assert.equal(hub.status()[0].state, "ready");
    assert.equal(await hub.get("mcp__fx__echo").run({ text: "ok" }, ctx()), "echo: ok");
    // Once replacement startup has settled, a later explicit reconnect still reconnects.
    await hub.reconnect("fx");
    assert.deepEqual(steps, ["closed", "start", "closed", "start"]);
  });

  test("enable() waits for the server it replaces to end before starting", async (t) => {
    const hub = hubOf({ fx: server() });
    await hub.start();
    const steps = [];
    let end;
    const mayEnd = new Promise((resolve) => (end = resolve));
    t.after(() => end());
    const { start, close } = StdioClientTransport.prototype;
    t.mock.method(StdioClientTransport.prototype, "start", async function () {
      steps.push("start");
      await start.call(this);
    });
    t.mock.method(StdioClientTransport.prototype, "close", async function () {
      await mayEnd;
      await close.call(this);
      steps.push("closed");
    });
    const { done } = hub.replace({ fx: server({ enabled: false, env: { A: "1" } }) });
    const enabled = hub.enable("fx");
    const also = hub.reconnect("fx");
    for (let i = 0; i < 20; i++) await new Promise(setImmediate);
    assert.deepEqual(steps, [], "disabled replacement enabled during teardown must wait");
    end();
    await Promise.all([done, enabled, also]);
    assert.deepEqual(steps, ["closed", "start"], "starts once after teardown");
    assert.equal(hub.status()[0].state, "ready");
  });

  test("a second replacement during teardown does not inherit the first replacement's startup", async (t) => {
    const hub = hubOf({ fx: server() });
    await hub.start();
    const steps = [];
    let end;
    const mayEnd = new Promise((resolve) => (end = resolve));
    t.after(() => end());
    const { start, close } = StdioClientTransport.prototype;
    t.mock.method(StdioClientTransport.prototype, "start", async function () {
      steps.push("start");
      await start.call(this);
    });
    t.mock.method(StdioClientTransport.prototype, "close", async function () {
      await mayEnd;
      await close.call(this);
      steps.push("closed");
    });
    hub.replace({ fx: server({ env: { A: "1" } }) });
    const firstReconnect = hub.reconnect("fx");
    void firstReconnect.catch(() => {});
    hub.replace({ fx: server({ env: { A: "2" } }) });
    const secondReconnect = hub.reconnect("fx");
    for (let i = 0; i < 20; i++) await new Promise(setImmediate);
    assert.deepEqual(steps, []);
    end();
    await assert.rejects(firstReconnect, /closed/);
    await Promise.all([hub.ready(60_000), secondReconnect]);
    assert.deepEqual(steps, ["closed", "start"]);
    assert.equal(hub.status()[0].state, "ready");
  });

  test("reconnect() on a disabled replacement does not poison a later enable()", async () => {
    const hub = hubOf({ fx: server() });
    await hub.start();
    const { done } = hub.replace({ fx: server({ enabled: false, env: { A: "1" } }) });
    const first = hub.reconnect("fx").catch((err) => err.message);
    await done;
    await hub.enable("fx");
    assert.match(await first, /disabled/);
    assert.equal(hub.status()[0].state, "ready");
    assert.equal(await hub.get("mcp__fx__echo").run({ text: "ok" }, ctx()), "echo: ok");
  });

  test("an onChange listener that reconnects or calls start() during multi-server replace() waits for teardown", async (t) => {
    const hub = hubOf({ other: server(), fx: server() });
    await hub.start();
    const steps = [];
    let end;
    const mayEnd = new Promise((resolve) => (end = resolve));
    t.after(() => end());
    const { start, close } = StdioClientTransport.prototype;
    let closeCount = 0;
    t.mock.method(StdioClientTransport.prototype, "start", async function () {
      steps.push("start");
      await start.call(this);
    });
    t.mock.method(StdioClientTransport.prototype, "close", async function () {
      const idx = ++closeCount;
      if (idx === 2) await mayEnd;
      await close.call(this);
      steps.push(`closed:${idx}`);
    });
    let reconnected;
    const unsub = hub.onChange(() => {
      if (reconnected) return;
      unsub();
      reconnected = hub.reconnect("fx");
    });
    const { done } = hub.replace({ fx: server({ env: { A: "1" } }) });
    for (let i = 0; i < 20; i++) await new Promise(setImmediate);
    assert.ok(reconnected, "listener fired synchronously while first server closed");
    assert.equal(steps.includes("start"), false, "fx replacement must wait for fx teardown");
    end();
    await Promise.all([done, reconnected]);
    assert.equal(steps.filter((s) => s === "start").length, 1, "replacement starts once");
    assert.ok(steps.indexOf("closed:2") < steps.indexOf("start"), "fx closes before its replacement starts");
    assert.equal(hub.status()[0].state, "ready");
  });

  test("reentrant start() from an onChange listener during replace() waits for teardown", async (t) => {
    const hub = hubOf({ fx: server({ enabled: false }) });
    await hub.enable("fx");
    const steps = [];
    let end;
    const mayEnd = new Promise((resolve) => (end = resolve));
    t.after(() => end());
    const { start, close } = StdioClientTransport.prototype;
    t.mock.method(StdioClientTransport.prototype, "start", async function () {
      steps.push("start");
      await start.call(this);
    });
    t.mock.method(StdioClientTransport.prototype, "close", async function () {
      await mayEnd;
      await close.call(this);
      steps.push("closed");
    });
    let started;
    const unsub = hub.onChange(() => {
      if (started) return;
      unsub();
      started = hub.start();
    });
    const { done } = hub.replace({ fx: server({ env: { A: "1" } }) });
    for (let i = 0; i < 20; i++) await new Promise(setImmediate);
    assert.ok(started);
    assert.deepEqual(steps, [], "reentrant start() must wait for old server to close");
    end();
    await Promise.all([done, started]);
    assert.deepEqual(steps, ["closed", "start"]);
    assert.equal(hub.status()[0].state, "ready");
  });

  test("ready() waits for an enabled replacement past teardown, and close() waits for ending servers", async (t) => {
    const hub = hubOf({ fx: server() });
    await hub.start();
    const { done } = hub.replace({ fx: server({ enabled: false, env: { A: "1" } }) });
    await done;
    let releaseStart;
    const mayStart = new Promise((resolve) => (releaseStart = resolve));
    t.after(() => releaseStart());
    const { start, close } = StdioClientTransport.prototype;
    t.mock.method(StdioClientTransport.prototype, "start", async function () {
      await mayStart;
      await start.call(this);
    });
    const enabled = hub.enable("fx");
    let readyDone = false;
    const waiting = hub.ready(60_000).then(() => {
      readyDone = true;
    });
    for (let i = 0; i < 20; i++) await new Promise(setImmediate);
    assert.equal(readyDone, false, "ready() waits while enabled replacement is connecting after teardown");
    releaseStart();
    await waiting;
    assert.equal(readyDone, true);
    assert.equal(hub.status()[0].state, "ready");
    await enabled;

    // Also verify close() waits for a server still ending from replace().
    let end2;
    const mayEnd2 = new Promise((resolve) => (end2 = resolve));
    t.after(() => end2());
    let secondClosed = false;
    t.mock.method(StdioClientTransport.prototype, "close", async function () {
      await mayEnd2;
      await close.call(this);
      secondClosed = true;
    });
    hub.replace({});
    let hubClosed = false;
    const closing = hub.close().then(() => {
      hubClosed = true;
    });
    for (let i = 0; i < 20; i++) await new Promise(setImmediate);
    assert.equal(hubClosed, false, "close() waits for ending server from replace()");
    end2();
    await closing;
    assert.equal(secondClosed, true);
  });

  test("a declared tool is not the tool of the server that comes in its place, which has rights of its own", async () => {
    const hub = hubOf({ fx: server({ exposure: "direct", autoApprove: "all" }) });
    await hub.start();
    const [echo] = hub.directTools();
    const deferred = hub.get(echo.name);
    assert.equal(echo.permission, "read");
    assert.deepEqual([hub.serves(echo), hub.serves(deferred), hub.serves({ name: echo.name })], [true, true, true]);
    await hub.replace({ fx: server({ exposure: "direct" }) }).done;
    assert.deepEqual([hub.serves(echo), hub.serves(deferred), hub.serves(hub.get(echo.name))], [false, false, true]);
    await assert.rejects(echo.run({ text: "x" }, ctx()), /no longer available/);
    assert.equal(hub.list()[0].name, echo.name, "served as deferred");
    assert.equal(hub.get(echo.name).permission, "exec");
  });

  test("askInPlan: the tools that a user's server names, declared or deferred; none of a project's server", async () => {
    const config = server({ exposure: "direct", askInPlan: ["echo", "dotted.name", "gone"] });
    const hub = hubOf({ fx: config, theirs: config }, { scopes: { theirs: "project" } });
    await hub.start();
    const asks = (tools) => tools.filter((t) => hub.asksInPlan(t)).map((t) => t.name);
    assert.deepEqual(asks(hub.directTools()), ["mcp__fx__echo", "mcp__fx__dotted_name"]);
    assert.equal(hub.asksInPlan(hub.get("mcp__fx__echo")), true);
    assert.equal(hub.get("mcp__fx__echo").permission, "exec", "it approves nothing");
    assert.equal(hub.asksInPlan({ ...hub.get("mcp__fx__echo") }), false, "not one that the hub did not give out");
  });
});
