// Changing the MCP servers while pure runs, over --rpc.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { api, client, root, tmp } from "./cli-harness.mjs";

const server = { command: process.execPath, args: [path.join(root, "packages/mcp/test/fixtures/server.mjs")] };
const place = () => {
  const [home, cwd] = [tmp(), tmp()];
  fs.mkdirSync(path.join(cwd, ".git"));
  return { home, cwd, env: { PURE_HOME: home }, mine: path.join(home, "mcp.json"), theirs: path.join(cwd, ".mcp.json") };
};
const declare = (file, mcpServers) => fs.writeFileSync(file, JSON.stringify({ mcpServers }));
const isState = (name, state) => (l) => l.type === "mcp_state" && l.name === name && l.state === state;
const row = (line, name) => line.servers.find((s) => s.name === name);

describe("--rpc reload_mcp", () => {
  test("the first server comes and goes while pure runs: the next task has its tools, and the one after is told", async () => {
    const { cwd, env, mine } = place();
    const asked = [];
    api.reply = (body) => (asked.push(JSON.stringify(body)), { text: "ok" });
    const c = await client(["-C", cwd], env);
    await c.run("one");
    assert.doesNotMatch(asked[0], /tool_search/);

    declare(mine, { fx: server });
    assert.equal(row(await c.ask({ type: "reload_mcp" }), "fx").state, "connecting", "the reply does not wait for it");
    await c.until(isState("fx", "ready"));
    await c.run("two");
    assert.match(asked[1], /mcp__fx__echo/);
    assert.match(asked[1], /"name":"tool_search"/);

    declare(mine, {});
    assert.deepEqual((await c.ask({ type: "reload_mcp" })).servers, []);
    await c.run("three");
    assert.match(asked[2], /removed mcp__fx__echo: no longer available/);
    await c.close();
  });

  test("a project's server that was edited waits for approval again, and can be approved then", async () => {
    const { cwd, env, theirs } = place();
    declare(theirs, { fx: server });
    const c = await client(["-C", cwd], env);
    const { id } = row(await c.ask({ type: "mcp" }), "fx");
    assert.equal(row(await c.ask({ type: "approve_mcp", ids: [id] }), "fx").state, "ready");

    declare(theirs, { fx: { ...server, autoApprove: "all" } });
    const edited = row(await c.ask({ type: "reload_mcp" }), "fx");
    assert.deepEqual([edited.state, edited.tools], ["pending", []]);
    assert.match((await c.ask({ type: "approve_mcp", ids: [id] })).message, /^not approved: /, "the hash of the one before");
    assert.equal(row(await c.ask({ type: "approve_mcp", ids: [edited.id] }), "fx").state, "ready");
    await c.close();
  });

  test('an "always" for a tool does not go over to the server that takes the place of its own', async () => {
    const { cwd, env, mine } = place();
    declare(mine, { fx: server });
    const c = await client(["-C", cwd], env);
    await c.until(isState("fx", "ready"));
    let n = 0;
    api.reply = ({ messages }) =>
      JSON.stringify(messages.at(-1)).includes("tool_result")
        ? { text: "done" }
        : { tool: { id: `t${++n}`, name: "tool_call", input: { name: "mcp__fx__echo", arguments: { text: "hi" } } } };
    /** Whether a task that calls the tool asks for it. */
    const asks = async (more) => {
      c.send({ type: "prompt", content: "go" });
      const e = await c.event("approval_request", "done");
      if (e.type === "done") return false;
      c.send({ type: "approve", id: e.id, allow: true, ...more });
      await c.event("done");
      return true;
    };
    assert.equal(await asks({ always: true }), true);
    assert.equal(await asks(), false);
    declare(mine, { fx: { ...server, env: { A: "1" } } });
    await c.ask({ type: "reload_mcp" });
    await c.until(isState("fx", "ready"));
    assert.equal(await asks(), true);
    await c.close();
  });
});
