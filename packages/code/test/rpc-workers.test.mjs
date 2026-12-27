// The requests of `pure --rpc` about a swarm's workers (modes/rpc-workers.ts).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { api, client, tmp } from "./cli-harness.mjs";

describe("--rpc: a swarm's workers", () => {
  test("workers and open_worker show each worker and what it did, also in a conversation that is opened again", async () => {
    const cwd = tmp();
    const isLead = (b) => b.tools.some((t) => t.name === "stop");
    const input = { name: "w", task: "look at a.txt", title: "  Look at\n the file " };
    api.reply = (b) => {
      if (isLead(b)) return JSON.stringify(b.messages).includes("Started w") ? { text: "ok" } : { tool: { id: "l1", name: "agent", input } };
      return b.messages.length === 1 ? { tool: { id: "t1", name: "ls", input: {} } } : { text: "nothing there" };
    };
    const c = await client(["-C", cwd, "--save"]);
    assert.deepEqual(await c.ask({ type: "workers" }), { type: "workers", workers: [], req: 1 });
    await c.ask({ type: "set", swarm: true });
    const before = Date.now();
    c.send({ type: "prompt", content: "go" });
    const started = await c.event("subagent_start");
    assert.deepEqual(started, { type: "subagent_start", path: "agent/w", depth: 1, role: "general", title: "Look at the file" });
    const [busy] = (await c.ask({ type: "workers" })).workers;
    assert.equal(busy.title, "Look at the file");
    if (!c.seen.some((l) => l.agent === "agent" && l.event?.type === "done")) await c.until((l) => l.agent === "agent" && l.event?.type === "done");
    const { session } = await c.ask({ type: "state" });
    const { workers } = await c.ask({ type: "workers" });
    const { events } = await c.ask({ type: "open_worker", name: "w" });
    await c.close();

    const { began, ended, usage, ...rest } = workers[0];
    assert.deepEqual(rest, { name: "w", role: "general", title: "Look at the file", state: "done", tasks: 1, turns: 2 });
    assert.ok(before <= began && began <= ended && ended <= Date.now());
    assert.ok(usage.outputTokens > 0);
    const seen = events.filter((e) => ["user", "tool_call", "tool_result", "text", "done"].includes(e.type));
    assert.deepEqual(
      seen.map((e) => [e.type, e.id ?? e.content ?? e.delta ?? e.result]),
      [
        ["user", "look at a.txt"],
        ["tool_call", "t1"],
        ["tool_result", "t1"],
        ["text", "nothing there"],
        ["done", "nothing there"],
      ],
    );

    const again = await client(["-C", cwd]);
    assert.equal((await again.ask({ type: "open", id: session })).state.swarm, false);
    assert.deepEqual((await again.ask({ type: "workers" })).workers, workers);
    assert.deepEqual((await again.ask({ type: "open_worker", name: "w" })).events, events);
    assert.equal((await again.ask({ type: "open_worker", name: "../w" })).message, "this conversation has no worker ../w");
    assert.match((await again.ask({ type: "open_worker" })).message, /needs a non-empty string "name"/);
    await again.close();
  });

  test("open_worker on a worker at work: a call that still runs has no result", async () => {
    const isLead = (b) => b.tools.some((t) => t.name === "stop");
    const command = `node -e "console.log('up'); setInterval(() => {}, 1000)"`;
    api.reply = (b) => {
      if (!isLead(b)) return { tool: { id: "t1", name: "shell", input: { command } } };
      return JSON.stringify(b.messages).includes("Started w")
        ? { text: "ok" }
        : { tool: { id: "l1", name: "agent", input: { name: "w", task: "serve" } } };
    };
    const c = await client(["-C", tmp(), "--allow", "all"]);
    await c.ask({ type: "set", swarm: true });
    c.send({ type: "prompt", content: "go" });
    await c.until((l) => l.event?.type === "tool_output" && l.agent === "agent/w"); // the worker has saved the call by then
    const { events } = await c.ask({ type: "open_worker", name: "w" });
    assert.deepEqual(
      events.flatMap((e) => (e.type.startsWith("tool_") ? [[e.type, e.id]] : [])),
      [["tool_call", "t1"]],
    );
    assert.equal((await c.ask({ type: "stop_worker", name: "w" })).type, "worker");
    await c.close();
  });
});
