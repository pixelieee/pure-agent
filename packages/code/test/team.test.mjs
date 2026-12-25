// Team mode's edges that a live run can't bring about on demand; what a model does with a team is checked by
// `npm run test:live`. The workers here are real `pure` processes; only the model's answers are scripted.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { parseArgs, workerArgs } from "../dist/cli/args.js";
import { loadConfig } from "../dist/config/settings.js";
import { Team } from "../dist/session/team.js";
import { api, start, tmp } from "./cli-harness.mjs";

const GENERAL = { name: "general", description: "", source: "builtin" };

/** A team whose worker "processes" are this script, and a lead's tool context that records events. */
function setup(script, opts = {}) {
  const dir = path.join(tmp(), "team");
  const events = [];
  const inputs = [];
  const ctx = { agent: "agent", signal: new AbortController().signal, emit: (e) => events.push(e), attach: (f) => (inputs.push(f), () => {}) };
  const launch = (_role, file) => ({ command: process.execPath, args: ["-e", script, file], env: process.env });
  const team = new Team({ dir, roles: [GENERAL], launch, gate: () => "ask", ...opts });
  return { team, dir, ctx, events, send: (i) => inputs.forEach((f) => f(i)) };
}
const never = new AbortController().signal;

describe("team mode", () => {
  test("two workers' calls with the same id are approved one by one", async () => {
    const cwd = tmp();
    const isLead = (b) => b.tools.some((t) => t.name === "stop");
    api.reply = (b) => {
      const said = JSON.stringify(b.messages);
      if (isLead(b)) {
        if (!said.includes("Started a")) return { tool: { id: "l1", name: "agent", input: { name: "a", task: "write a.txt" } } };
        if (!said.includes("Started b")) return { tool: { id: "l2", name: "agent", input: { name: "b", task: "write b.txt" } } };
        return { text: "ok" };
      }
      const file = said.includes("write a.txt") ? "a.txt" : "b.txt";
      return b.messages.length === 1 ? { tool: { id: "same", name: "write", input: { path: file, content: "x" } } } : { text: "ok" };
    };
    const p = start(["--rpc", "--team", "-C", cwd]);
    const asked = [];
    p.child.stdin.write('{"type":"prompt","content":"go"}\n');
    for (;;) {
      const m = await p.next();
      if (m.event?.type === "approval_request" && asked.push(m.event.id) === 2)
        for (const id of asked) p.child.stdin.write(`${JSON.stringify({ type: "approve", id, allow: id.startsWith("b:") })}\n`);
      if (m.event?.type === "done" && m.agent === "agent") {
        assert.deepEqual(m.event.children.map((c) => [c.path, c.stopReason]).sort(), [
          ["agent/a", "end_turn"],
          ["agent/b", "end_turn"],
        ]);
        break;
      }
    }
    p.child.stdin.end();
    assert.equal(await p.exited, 0);
    assert.deepEqual(asked.sort(), ["a:same", "b:same"]);
    assert.deepEqual(fs.readdirSync(cwd), ["b.txt"]);
  });

  test("a message that comes as the worker finishes is not lost: it goes on with it", async () => {
    // Reads its task, waits for the message, and ends without having read it; the second process reads it as its task.
    const script = `const say = (event) => console.log(JSON.stringify({ seq: 0, agent: "agent", time: 0, event }));
      const rl = require("readline").createInterface({ input: process.stdin }); let task;
      const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
      rl.on("line", (l) => { const m = JSON.parse(l);
        if (m.type === "prompt") { task = m.content; say({ type: "user", content: task }); }
        if (m.type === "steer" || task !== "first") say({ type: "done", stopReason: "end_turn", turns: 1, result: "did " + task, usage }); });`;
    const { team, ctx } = setup(script);
    team.start("w", "first", undefined, ctx);
    team.send("w", "second", ctx);
    let got = "";
    while (await team.wait(never)) got += `${team.take().content}\n`;
    assert.match(got, /did first[\s\S]*did second/);
    assert.equal(team.list()[0].tasks, 2);
  });

  test("a worker whose process dies is reported with its error, and not started again after three times", async () => {
    const { team, ctx } = setup(`process.stderr.write("no such model"); process.exit(1)`);
    team.start("w", "go", undefined, ctx);
    for (let i = 0; i < 3; i++) {
      if (i) team.send("w", "again", ctx);
      assert.equal(await team.wait(never), true);
      const r = team.take();
      assert.match(r.content, /Worker w failed: no such model/);
      assert.equal(r.children[0].stopReason, "error");
    }
    assert.throws(() => team.send("w", "again", ctx), /failed 3 times in a row/);
    assert.equal(await team.wait(never), false, "nothing is going on any more");
  });

  test("a worker killed while it waits for approval takes its question back", async () => {
    const ask = { type: "approval_request", id: "c1", name: "shell", input: {}, permission: "exec" };
    const { team, ctx, events } = setup(
      `console.log(${JSON.stringify(JSON.stringify({ seq: 0, agent: "agent", time: 0, event: ask }))}); setTimeout(() => process.exit(1), 100); setInterval(() => {}, 1e3)`,
    );
    team.start("w", "go", undefined, ctx);
    await team.wait(never);
    const about = events.map((e) => e.event).filter((e) => e.id === "w:c1");
    assert.deepEqual(
      about.map((e) => [e.type, e.allow]),
      [
        ["approval_request", undefined],
        ["approval", false],
      ],
    );
  });

  test("workers get the session's flags but not its --allow; a project can't set the team's limits", () => {
    const { opt } = parseArgs(["-y", "--allow", "exec", "--no-mcp", "--mcp-config", "a.json", "--pass-env", "X", "-t", "read,shell", "go"]);
    const args = workerArgs(opt, { model: "p/m", effort: "low", session: "s.jsonl" });
    for (const a of ["--worker", "--model=p/m", "--no-mcp", "--mcp-config=a.json", "--pass-env=X", "--tools=read,shell"])
      assert.ok(args.includes(a), a);
    assert.ok(!args.some((a) => /allow|yes/.test(a)));
    assert.ok(workerArgs(opt, { model: "m", effort: "low", session: "s", tools: ["read"] }).includes("--tools=read"));

    const [home, cwd] = [tmp(), tmp()];
    fs.mkdirSync(path.join(cwd, ".pure"));
    fs.writeFileSync(path.join(cwd, ".pure", "config.json"), '{"team":{"workers":16}}');
    fs.writeFileSync(path.join(home, "config.json"), '{"team":{"workers":2}}');
    assert.deepEqual(loadConfig(home, cwd).team, { workers: 2 });
  });
});
