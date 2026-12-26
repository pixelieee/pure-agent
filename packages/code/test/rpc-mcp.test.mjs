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
const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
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

  test("an approval that is taken back closes the server, now and at later starts, also with --trust-project-mcp", async () => {
    const { cwd, env, theirs } = place();
    declare(theirs, { fx: server });
    for (const [args, before] of [
      [[], "pending"],
      [["--trust-project-mcp"], "connecting"],
      [[], "pending"],
    ]) {
      const c = await client(["-C", cwd, ...args], env);
      const { id, state } = row(await c.ask({ type: "mcp" }), "fx");
      assert.equal(state === "ready" ? "connecting" : state, before);
      if (before === "pending") await c.ask({ type: "approve_mcp", ids: [id] });
      const back = row(await c.ask({ type: "revoke_mcp", ids: [id] }), "fx");
      assert.deepEqual([back.state, back.tools], ["pending", []]);
      assert.match((await c.ask({ type: "reconnect_mcp", name: "fx" })).message, /waits for approval/);
      await c.close();
    }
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

describe("--rpc save_mcp and remove_mcp", () => {
  test("add, change, turn off and on, and remove a server, without its keys in any line", async () => {
    const { cwd, env, mine } = place();
    const c = await client(["-C", cwd], env);
    const empty = await c.ask({ type: "mcp" });
    assert.deepEqual([empty.file, empty.version, empty.servers], [mine, null, []]);

    const added = await c.ask({ type: "save_mcp", name: "fx", server: { ...server, env: { A_KEY: "secret-1" } }, version: empty.version });
    assert.equal(row(added, "fx").state, "connecting", "the reply does not wait for it");
    assert.deepEqual([row(added, "fx").declaration, row(added, "fx").envNames], [server, ["A_KEY"]]);
    await c.until(isState("fx", "ready"));

    const stale = await c.ask({ type: "save_mcp", name: "fx", server: { enabled: false }, version: empty.version });
    assert.match(stale.message, /mcp\.json has changed since it was read; nothing was saved/);

    const off = await c.ask({ type: "save_mcp", name: "fx", server: { enabled: false }, version: added.version });
    assert.deepEqual([row(off, "fx").state, row(off, "fx").tools], ["off", []]);
    assert.deepEqual(read(mine).mcpServers.fx, { ...server, env: { A_KEY: "secret-1" }, enabled: false });
    await c.ask({ type: "save_mcp", name: "fx", server: { enabled: null } });
    await c.until(isState("fx", "ready"));

    assert.deepEqual((await c.ask({ type: "remove_mcp", name: "fx" })).servers, []);
    assert.deepEqual(read(mine), { mcpServers: {} });
    assert.match((await c.ask({ type: "remove_mcp", name: "fx" })).message, /no MCP server named "fx"/);
    assert.doesNotMatch(c.output(), /secret-/);
    await c.close();
  });

  test("a project's file is never written, nor one of --mcp-config, and what the project declares still waits for approval", async () => {
    const { home, cwd, env, mine, theirs } = place();
    declare(theirs, { fx: server });
    const given = path.join(home, "given.json");
    declare(given, { extra: { ...server, enabled: false } });
    const before = [theirs, given].map((f) => fs.readFileSync(f, "utf8"));
    const c = await client(["-C", cwd, "--mcp-config", given], env);
    assert.match((await c.ask({ type: "remove_mcp", name: "fx" })).message, /no MCP server named "fx"/);
    for (const type of ["save_mcp", "remove_mcp"])
      assert.match((await c.ask({ type, name: "extra", server: { enabled: null } })).message, /extra is declared in .*given\.json: change it there/);

    // One of the user's with the same name counts before it; without that, the project's waits as before.
    assert.equal(row(await c.ask({ type: "save_mcp", name: "fx", server: { ...server, enabled: false } }), "fx").source, "user");
    const back = row(await c.ask({ type: "remove_mcp", name: "fx" }), "fx");
    assert.deepEqual([back.source, back.state], ["project", "pending"]);
    assert.deepEqual(read(mine), { mcpServers: {} });
    assert.deepEqual(
      [theirs, given].map((f) => fs.readFileSync(f, "utf8")),
      before,
    );
    await c.close();
  });

  test("a line that says no change, or no version, changes nothing", async () => {
    const { cwd, env, mine } = place();
    const c = await client(["-C", cwd], env);
    for (const [line, error] of [
      [{ type: "save_mcp", server }, /needs a non-empty string "name"/],
      [{ type: "save_mcp", name: "fx" }, /needs an object "server"/],
      [{ type: "save_mcp", name: "fx", server: {} }, /needs an object "server"/],
      [{ type: "save_mcp", name: "fx", server, version: 3 }, /takes as "version" what the list gave/],
    ])
      assert.match((await c.ask(line)).message, error);
    assert.equal(fs.existsSync(mine), false);
    await c.close();
  });
});
