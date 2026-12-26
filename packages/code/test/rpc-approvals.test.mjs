// Approvals over `pure --rpc` (modes/approvals.ts, modes/rpc.ts): a lasting yes, and a mode set while calls wait.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { findShell } from "@pure-agent/core";
import { SessionStore } from "../dist/session/store.js";
import { api, client, root, tmp } from "./cli-harness.mjs";

/** The shell tool runs bash here: "always" then takes chains apart. Else it is Windows PowerShell. */
const bash = findShell().name === "bash";

const shell = (command) => ({ name: "shell", input: { command } });
const write = (file) => ({ name: "write", input: { path: file, content: "x" } });
const always = { allow: true, always: true };

/** A task that makes this call: what its approval_request offers, and the mode after `answer`; undefined if it did not ask. */
async function call(c, tool, answer = { allow: false }) {
  const replies = [{ tool: { id: "t1", ...tool } }];
  api.reply = () => replies.shift() ?? { text: "ok" };
  c.send({ type: "prompt", content: "go" });
  const { type, id, always } = await c.event("approval_request", "tool_result");
  if (type === "approval_request") c.send({ type: "approve", id, ...answer });
  await c.event("done");
  return type === "approval_request" ? { always, mode: (await c.ask({ type: "state" })).mode } : undefined;
}

describe("--rpc approvals", () => {
  test("modes: a call that waits is run, refused, or still asked by the mode that is set, a sub-agent's too", async () => {
    const cwd = tmp();
    const c = await client(["-C", cwd]);
    /** A task whose call asks in `ask` mode; then the mode is set. */
    const wait = async (mode, tool, sub) => {
      await c.ask({ type: "set", mode: "ask" });
      const replies = [
        ...(sub ? [{ tool: { id: "s1", name: "agent", input: { agent: "general", task: "x" } } }] : []),
        { tool: { id: "t1", ...tool } },
      ];
      api.reply = () => replies.shift() ?? { text: "ok" };
      c.send({ type: "prompt", content: "go" });
      const { id } = await c.event("approval_request");
      await c.ask({ type: "set", mode });
      return id;
    };
    const ended = () => c.until((l) => l.agent === "agent" && l.event?.type === "done");
    const result = () => c.seen.findLast((l) => l.agent === "agent" && l.event?.type === "tool_result").event;

    await wait("accept-edits", write("sub.txt"), true);
    await ended();
    assert.equal(fs.existsSync(path.join(cwd, "sub.txt")), true);
    await wait("plan", write("no.txt"));
    await ended();
    assert.deepEqual([result().isError, result().output], [true, "plan mode: propose the change instead"]);
    // Both still ask: only this answer ends the task.
    for (const [mode, tool] of [
      ["accept-edits", { name: "shell", input: { command: "echo hi" } }],
      ["auto", write(".git/hooks/pre-commit")],
    ]) {
      const id = await wait(mode, tool);
      c.send({ type: "approve", id, allow: false, reason: `no in ${mode}` });
      await ended();
      assert.equal(result().output, `The user refused this call, so it did not run. Their reason: no in ${mode}`);
    }
    await c.close();
  });

  test("approve always: the request says what it covers, and what it covers is not asked again in this process", async () => {
    const c = await client(["-C", tmp()]);
    assert.deepEqual(await call(c, shell("echo hi"), always), { always: "echo …", mode: "ask" });
    assert.equal(await call(c, shell("echo hi there")), undefined);
    if (bash) assert.equal(await call(c, shell("echo hi; echo x 2>/dev/null")), undefined);
    assert.equal((await call(c, shell("echo hi > x"))).always, "echo hi > x");
    assert.equal((await call(c, shell("git -C dir status"))).always, "git -C dir status");
    // A hook's ask offers no "always", and one sent all the same makes no rule.
    assert.deepEqual(await call(c, write(".git/one"), always), { always: undefined, mode: "ask" });
    assert.deepEqual(await call(c, write("a.txt"), always), { always: "accept-edits", mode: "accept-edits" });
    assert.equal(await call(c, write("b.txt")), undefined);
    assert.notEqual(await call(c, write(".git/two")), undefined);
    assert.equal(c.seen.filter((l) => l.type === "state" && l.req === undefined).length, 0, "no reply without a req");
    const last = { tool: { id: "t2", ...shell("git --version") } };
    let n = 0;
    api.reply = () => (n++ ? { text: "ok" } : last);
    c.send({ type: "prompt", content: "go" });
    await c.event("approval_request");
    assert.equal((await c.ask({ type: "approve", id: "t2", ...always })).mode, "accept-edits");
    await c.event("done");
    await c.close();
  });

  test("approve always, and a mode that is set, count for swarm workers that wait", async () => {
    const cwd = tmp();
    const isLead = (b) => b.tools.some((t) => t.name === "stop");
    let command;
    api.reply = (b) => {
      const said = JSON.stringify(b.messages);
      if (!isLead(b)) return b.messages.length === 1 ? { tool: { id: "same", name: "shell", input: { command } } } : { text: "ok" };
      const next = ["a", "b"].find((name) => !said.includes(`Started ${name}`));
      return next ? { tool: { id: next, name: "agent", input: { name: next, task: "look" } } } : { text: "ok" };
    };
    for (const last of ["always", "mode"]) {
      command = `echo ${last}`;
      const c = await client(["-C", cwd, "--swarm"]);
      c.send({ type: "prompt", content: "go" });
      const asked = [await c.event("approval_request"), await c.event("approval_request")];
      assert.match(
        asked
          .map((e) => e.id)
          .sort()
          .join(" "),
        /^a#\d+#same b#\d+#same$/,
      );
      assert.deepEqual(
        asked.map((e) => e.always),
        ["echo …", "echo …"],
      );
      // One message, and neither waits any more.
      c.send(last === "always" ? { type: "approve", id: asked[1].id, allow: true, always: true } : { type: "set", mode: "auto" });
      await c.until((l) => l.agent === "agent" && l.event?.type === "done");
      const ran = c.seen.filter((l) => l.event?.type === "tool_result" && l.event.id.endsWith("#same"));
      assert.deepEqual(
        ran.map((l) => l.event.isError),
        [false, false],
      );
      await c.close();
    }
  });

  test("a mode that is set answers a swarm worker's MCP call that waits", async () => {
    const [home, cwd] = [tmp(), tmp()];
    const fx = { command: process.execPath, args: [path.join(root, "packages/mcp/test/fixtures/server.mjs")] };
    fs.writeFileSync(path.join(home, "mcp.json"), JSON.stringify({ mcpServers: { fx } }));
    const echo = { tool: { id: "echo", name: "tool_call", input: { name: "mcp__fx__echo", arguments: { text: "hi" } } } };
    const lead = [{ tool: { id: "w1", name: "agent", input: { name: "w1", task: "look" } } }];
    const worker = [echo];
    api.reply = ({ tools }) => (tools.some((t) => t.name === "stop") ? lead : worker).shift() ?? { text: "ok" };
    const c = await client(["-C", cwd, "--swarm"], { PURE_HOME: home });
    await c.until((l) => l.type === "mcp_state" && l.state === "ready");
    c.send({ type: "prompt", content: "go" });
    const { id, reason } = await c.event("approval_request");
    assert.equal(reason, "a worker's MCP calls ask each time");
    c.send({ type: "set", mode: "auto" });
    await c.until((l) => l.agent === "agent" && l.event?.type === "done");
    const ran = c.seen.filter((l) => l.event?.type === "tool_result" && l.event.id === id);
    assert.deepEqual(
      ran.map((l) => l.event.isError),
      [false],
    );
    await c.close();
  });

  test("approve always: what was allowed holds after reset and open", async () => {
    const cwd = tmp();
    new SessionStore(process.env.PURE_HOME, cwd).save("aaaaaaaa", [{ type: "user", content: "before" }], "anthropic/x", 1);
    const c = await client(["-C", cwd]);
    assert.deepEqual(await call(c, shell("echo hi"), always), { always: "echo …", mode: "ask" });
    assert.deepEqual(await call(c, write("a.txt"), always), { always: "accept-edits", mode: "accept-edits" });
    for (const change of [{ type: "reset" }, { type: "open", id: "aaaaaaaa" }]) {
      const reply = await c.ask(change);
      assert.notEqual(reply.type, "error", reply.message);
      assert.equal(await call(c, shell("echo hi there")), undefined, `a command after ${change.type}`);
      assert.equal(await call(c, write("b.txt")), undefined, `a write after ${change.type}`);
      assert.notEqual(await call(c, shell("mkdir x")), undefined, "another command still asks");
    }
    await c.close();
  });
});
