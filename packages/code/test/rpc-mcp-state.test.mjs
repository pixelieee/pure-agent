// How --rpc tells about the MCP servers without being asked (modes/rpc-mcp-state.ts), and what the first task waits for.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { api, client, root, tmp } from "./cli-harness.mjs";

const fixture = path.join(root, "packages/mcp/test/fixtures/server.mjs");
/** A home whose mcp.json declares these servers, and an empty directory to work in. Tasks wait for them as long as it takes. */
function place(mcpServers) {
  const [home, cwd] = [tmp(), tmp()];
  fs.writeFileSync(path.join(home, "mcp.json"), JSON.stringify({ mcpServers }));
  return { cwd, env: { PURE_HOME: home, PURE_MCP_WAIT: "3600" } };
}
/** A server that answers nothing until there is a file `gate` in `cwd`. */
function gated(cwd) {
  const file = path.join(tmp(), "gated.mjs");
  const wait = `await new Promise((ok) => { const w = fs.watch(".", look); function look() { if (fs.existsSync("gate")) w.close(), ok(); } look(); });`;
  fs.writeFileSync(
    file,
    `import fs from "node:fs";\n${wait}\nawait import(${JSON.stringify(new URL(`file:///${fixture.replaceAll("\\", "/")}`).href)});\n`,
  );
  return { server: { command: process.execPath, args: [file], protocol: "legacy" }, open: () => fs.writeFileSync(path.join(cwd, "gate"), "") };
}
const states = (c, name) => c.seen.filter((l) => l.type === "mcp_state" && l.name === name).map((l) => l.state);

test("`ready` comes before the servers answer, a line tells each change, and the first task waits for them", async () => {
  const { cwd, env } = place({});
  const slow = gated(cwd);
  fs.writeFileSync(
    path.join(env.PURE_HOME, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        slow: { ...slow.server, exposure: "direct" },
        broken: { command: "no-such-program", args: ["--key=secret-1"] },
        off: { command: "x", enabled: false },
      },
    }),
  );
  const asked = [];
  api.reply = (body) => (asked.push(body.tools.map((t) => t.name)), { text: "ok" });
  const c = await client(["-C", cwd], env);
  const failed = await c.until((l) => l.type === "mcp_state" && l.state === "failed");
  assert.equal(failed.name, "broken");
  assert.match(failed.error, /no-such-program/);
  assert.deepEqual([states(c, "slow"), states(c, "off")], [["connecting"], ["off"]]);

  c.send({ type: "prompt", content: "go" });
  assert.equal((await c.ask({ type: "state" })).running, true);
  assert.deepEqual(asked, []);
  slow.open();
  const ready = await c.until((l) => l.type === "mcp_state" && l.state === "ready");
  assert.deepEqual([ready.name, ready.tools.slice(0, 2)], ["slow", ["echo", "big"]]);
  await c.event("done");
  assert.ok(asked[0].includes("mcp__slow__echo"), "a direct server's tools are declared in the first request");
  await c.close();
  assert.deepEqual(states(c, "slow"), ["connecting", "ready"], "no line twice, and none about the end");
  assert.doesNotMatch(c.output(), /secret-1/);
});

test("a task that waits for a server can be interrupted, and takes messages; the next one still gets the direct tools", async () => {
  const { cwd, env } = place({});
  const slow = gated(cwd);
  fs.writeFileSync(path.join(env.PURE_HOME, "mcp.json"), JSON.stringify({ mcpServers: { slow: { ...slow.server, exposure: "direct" } } }));
  const asked = [];
  const tools = [];
  api.reply = (body) => (asked.push(JSON.stringify(body.messages)), tools.push(body.tools.map((t) => t.name)), { text: "ok" });
  const c = await client(["-C", cwd], env);
  c.send({ type: "prompt", content: "one" });
  c.send({ type: "interrupt" });
  assert.equal((await c.event("done")).stopReason, "interrupted");
  assert.deepEqual(asked, []);

  c.send({ type: "prompt", content: "two" });
  c.send({ type: "steer", content: "three" });
  slow.open();
  await c.event("done");
  assert.match(asked[0], /two.*three/);
  assert.ok(tools[0].includes("mcp__slow__echo"));
  await c.close();
});

test("a task goes on without a server that takes longer than PURE_MCP_WAIT; its tools are announced later", async () => {
  const { cwd, env } = place({});
  const slow = gated(cwd);
  fs.writeFileSync(path.join(env.PURE_HOME, "mcp.json"), JSON.stringify({ mcpServers: { slow: { ...slow.server, exposure: "direct" } } }));
  const asked = [];
  api.reply = (body) => (asked.push(JSON.stringify(body)), { text: "ok" });
  const c = await client(["-C", cwd], { ...env, PURE_MCP_WAIT: "0" });
  await c.run("one");
  assert.deepEqual(states(c, "slow"), ["connecting"]);
  assert.doesNotMatch(asked[0], /mcp__slow__echo/);
  slow.open();
  await c.until((l) => l.type === "mcp_state" && l.state === "ready");
  await c.run("two");
  const { tools, messages } = JSON.parse(asked[1]);
  assert.match(JSON.stringify(messages), /mcp__slow__echo/);
  assert.equal(
    tools.some((t) => t.name === "mcp__slow__echo"),
    false,
    "deferred: the model has answered without it",
  );
  await c.close();
});

test("an unknown skill is said at once, not after the wait", async () => {
  const { cwd, env } = place({});
  fs.writeFileSync(path.join(env.PURE_HOME, "mcp.json"), JSON.stringify({ mcpServers: { slow: gated(cwd).server } }));
  const c = await client(["-C", cwd], env);
  c.send({ type: "prompt", content: "/skill:nope" });
  assert.match((await c.until((l) => l.type === "error")).message, /no skill named nope/);
  assert.deepEqual(states(c, "slow"), ["connecting"]);
  await c.close();
});

test("an unknown skill sent to a task that still waits to start is said at once, and the task and the next message go on", async () => {
  const { cwd, env } = place({});
  const slow = gated(cwd);
  fs.writeFileSync(path.join(env.PURE_HOME, "mcp.json"), JSON.stringify({ mcpServers: { slow: slow.server } }));
  const asked = [];
  api.reply = (body) => (asked.push(JSON.stringify(body)), { text: "ok" });
  const c = await client(["-C", cwd], env);
  c.send({ type: "prompt", content: "go" });
  c.send({ type: "steer", content: "/skill:nope" });
  assert.match((await c.until((l) => l.type === "error")).message, /no skill named nope/);
  c.send({ type: "steer", content: "and this" });
  assert.equal((await c.ask({ type: "state" })).running, true);
  slow.open();
  await c.event("done");
  assert.match(asked.at(-1), /and this/);
  assert.doesNotMatch(asked.join(), /nope/);
  await c.close();
});

test("a task waits for a server that was added just before it", async () => {
  const { cwd, env } = place({});
  const slow = gated(cwd);
  const asked = [];
  api.reply = (body) => (asked.push(JSON.stringify(body)), { text: "ok" });
  const c = await client(["-C", cwd], env);
  fs.writeFileSync(path.join(env.PURE_HOME, "mcp.json"), JSON.stringify({ mcpServers: { slow: slow.server } }));
  await c.ask({ type: "reload_mcp" });
  c.send({ type: "prompt", content: "go" });
  assert.equal((await c.ask({ type: "state" })).running, true);
  assert.deepEqual(asked, []);
  slow.open();
  await c.event("done");
  assert.match(asked[0], /mcp__slow__echo/);
  await c.close();
});
