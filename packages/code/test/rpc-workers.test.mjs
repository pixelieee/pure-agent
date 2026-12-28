// The requests of `pure --rpc` about a swarm (modes/rpc-workers.ts): its workers, and `set` with `swarm`.
import assert from "node:assert/strict";
import path from "node:path";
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

  test("set swarm: on, the agent leads workers, each start with its role; off, it is told so and has its own tools again", async () => {
    const bodies = [];
    const isLead = (b) => b.tools.some((t) => t.name === "stop");
    api.reply = (b) => {
      bodies.push(b);
      return isLead(b) && !JSON.stringify(b.messages).includes("Started w")
        ? { tool: { id: "l1", name: "agent", input: { name: "w", task: "look", role: "explore" } } }
        : { text: "ok" };
    };
    const told = (what) => JSON.stringify(bodies.at(-1).messages).split(what).length - 1;
    const [ON, OFF] = ["The user turned on swarm mode.", "Swarm mode is off now"];
    const c = await client(["-C", tmp()]);
    // Turned on and off before a task, it leaves no word of it.
    assert.equal((await c.ask({ type: "set", swarm: true })).swarm, true);
    assert.equal((await c.ask({ type: "set", swarm: false })).swarm, false);
    await c.run("alone");
    assert.deepEqual([told(ON), told(OFF)], [0, 0]);

    assert.equal((await c.ask({ type: "set", swarm: true })).swarm, true);
    assert.equal((await c.ask({ type: "set", swarm: true })).swarm, true);
    c.send({ type: "prompt", content: "go" });
    assert.deepEqual(await c.event("subagent_start"), { type: "subagent_start", path: "agent/w", depth: 1, role: "explore" });
    assert.equal((await c.ask({ type: "set", swarm: false })).message, "busy");
    await c.until((l) => l.agent === "agent" && l.event?.type === "done");
    assert.equal((await c.ask({ type: "state" })).swarm, true);
    assert.equal(told(ON), 1);

    assert.equal((await c.ask({ type: "set", swarm: false })).swarm, false);
    await c.run("alone again");
    assert.ok(!isLead(bodies.at(-1)));
    assert.equal(told(OFF), 1);
    assert.equal((await c.ask({ type: "set", swarm: "yes" })).message, '"swarm" is true or false');
    await c.close();

    const worker = await client(["-C", tmp(), "--worker"]);
    assert.equal((await worker.ask({ type: "set", swarm: true })).message, "this session has no swarm mode");
    await worker.close();
  });

  test("set swarm: off is said also when the word that it is on still waited (#266)", async () => {
    let last;
    api.reply = (body) => ((last = JSON.stringify(body.messages)), { text: "ok" });
    // No folder is made before a worker needs one, so a missing temporary directory does not stop `set` halfway.
    const none = path.join(tmp(), "none");
    const c = await client(["-C", tmp()], { TMPDIR: none, TEMP: none, TMP: none });
    const { swarm, mode } = await c.ask({ type: "set", swarm: true, mode: "plan" });
    assert.deepEqual([swarm, mode], [true, "plan"]);
    c.send({ type: "prompt", content: "/skill:none" });
    await c.until((l) => l.type === "error" && /no skill named none/.test(l.message));
    assert.equal((await c.ask({ type: "set", swarm: false })).swarm, false);
    await c.run("go");
    assert.ok(last.indexOf("The user turned on swarm mode.") < last.indexOf("Swarm mode is off now"), last);
    await c.close();
  });

  test("steer_worker and stop_worker: the user steps in with one worker, and the lead is told who stopped it", async () => {
    const seen = [];
    const isLead = (b) => b.tools.some((t) => t.name === "stop");
    api.reply = (b) => {
      const said = JSON.stringify(b.messages);
      seen.push(said);
      if (isLead(b)) return said.includes("Started w") ? { text: "ok" } : { tool: { id: "l1", name: "agent", input: { name: "w", task: "look" } } };
      // The worker asks to write until it has the user's message, and then once more.
      return { tool: { id: `t${b.messages.length}`, name: "write", input: { path: "x.txt", content: "x" } } };
    };
    const c = await client(["-C", tmp()]);
    assert.equal((await c.ask({ type: "stop_worker", name: "w" })).message, "swarm mode is off");
    await c.ask({ type: "set", swarm: true });
    c.send({ type: "prompt", content: "go" });
    const first = await c.event("approval_request");
    assert.match((await c.ask({ type: "steer_worker", name: "x", content: "hi" })).message, /No worker named x\. Workers: w/);
    const { type, name, role, state, doing } = await c.ask({ type: "steer_worker", name: "w", content: "only the docs" });
    assert.deepEqual({ type, name, role, state, doing }, { type: "worker", name: "w", role: "general", state: "working", doing: "write" });
    c.send({ type: "approve", id: first.id, allow: false });
    await c.event("approval_request");
    assert.match(seen.at(-1), /only the docs/);
    assert.equal((await c.ask({ type: "stop_worker", name: "w" })).state, "stopped");
    if (!c.seen.some((l) => l.agent === "agent" && l.event?.type === "done")) await c.until((l) => l.agent === "agent" && l.event?.type === "done");
    assert.match(seen.at(-1), /Worker w was stopped by the user/);
    assert.match((await c.ask({ type: "steer_worker", name: "w", content: "go on" })).message, /w is not working/);
    await c.close();
  });
});
