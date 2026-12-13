// ToolContext.ask: a tool asks the user, answered in-process or by the client (question_request / answer).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Agent } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";

const Q = [{ question: "Which database?", header: "Database", options: [{ label: "Postgres" }, { label: "SQLite" }] }];
/** A tool that asks `times` times and returns the answers as JSON. */
const asker = (times = 1, questions = Q) => ({
  name: "pick",
  description: "asks",
  permission: "read",
  inputSchema: { type: "object" },
  run: async (_input, ctx) => {
    const got = [];
    for (let i = 0; i < times; i++) got.push(await ctx.ask(questions));
    return JSON.stringify(got);
  },
});
const once = () => fakeClient((n) => (n === 1 ? { stop_reason: "tool_use", content: [toolUse("c1", "pick", {})] } : { content: [text("done")] }));
const resultOf = (agent) => agent.log.find((e) => e.type === "tool_result");

/** Run, answering each question_request with `reply(event)`; returns the run's events. */
async function drive(agent, reply) {
  const run = agent.stream("go");
  const events = [];
  for await (const env of run) {
    events.push(env.event);
    if (env.event.type === "question_request") {
      const input = reply(env.event);
      if (input) run.send(input);
    }
  }
  return { events, result: await run.result };
}

describe("ask", () => {
  test("the client path: one question_request with the call id; the answer comes back; a second ask is #2", async () => {
    const agent = new Agent({ client: once(), tools: [asker(2)], askUser: () => "client", system: "s" });
    const { events } = await drive(agent, (e) => ({ type: "answer", id: e.id, answers: [[e.id === "c1" ? "Postgres" : "SQLite"]] }));
    const asks = events.filter((e) => e.type === "question_request");
    assert.deepEqual(
      asks.map((e) => e.id),
      ["c1", "c1#2"],
    );
    assert.deepEqual(asks[0].questions, Q);
    assert.deepEqual(JSON.parse(resultOf(agent).output), [{ answers: [["Postgres"]] }, { answers: [["SQLite"]] }]);
  });

  test("no answers is a dismissal, with its reason; a malformed answer is a dismissal too", async () => {
    for (const [input, want] of [
      [{ reason: "The client closed its input." }, { dismissed: true, reason: "The client closed its input." }],
      [{ answers: [["a"], ["b"]] }, { dismissed: true }],
      [{ answers: [[1]] }, { dismissed: true }],
      [{ answers: "Postgres" }, { dismissed: true }],
    ]) {
      const agent = new Agent({ client: once(), tools: [asker()], askUser: () => "client", system: "s" });
      await drive(agent, (e) => ({ type: "answer", id: e.id, ...input }));
      assert.deepEqual(JSON.parse(resultOf(agent).output), [want]);
    }
  });

  test("an in-process answerer emits no event; without one, asking is an error result", async () => {
    const seen = [];
    const agent = new Agent({ client: once(), tools: [asker()], askUser: (qs) => (seen.push(qs), { answers: [["SQLite"]] }), system: "s" });
    const { events } = await drive(agent, () => undefined);
    assert.equal(events.filter((e) => e.type === "question_request").length, 0);
    assert.deepEqual(seen, [Q]);
    assert.deepEqual(JSON.parse(resultOf(agent).output), [{ answers: [["SQLite"]] }]);
    const nobody = new Agent({ client: once(), tools: [asker()], system: "s" });
    await nobody.run("go");
    assert.equal(resultOf(nobody).isError, true);
    assert.match(resultOf(nobody).output, /^Nobody can answer questions here/);
  });

  test("a sub-agent can't ask; an interrupt while waiting cancels the call and the run", async () => {
    const child = new Agent({
      client: fakeClient((n) => (n === 1 ? { stop_reason: "tool_use", content: [toolUse("k1", "pick", {})] } : { content: [text("child done")] })),
      tools: [asker()],
      askUser: () => "client",
      system: "c",
    });
    const lead = new Agent({
      client: fakeClient((n) =>
        n === 1 ? { stop_reason: "tool_use", content: [toolUse("s1", "helper", { task: "x" })] } : { content: [text("ok")] },
      ),
      tools: [child.asTool({ name: "helper", description: "helps" })],
      askUser: () => "client",
      system: "s",
    });
    const { events } = await drive(lead, () => assert.fail("no question reaches the client"));
    assert.equal(events.filter((e) => e.type === "question_request").length, 0);
    assert.match(JSON.stringify(events), /A sub-agent can't ask the user/, "the sub-agent's tool result says so");

    const agent = new Agent({ client: once(), tools: [asker()], askUser: () => "client", system: "s" });
    const run = agent.stream("go");
    for await (const env of run) if (env.event.type === "question_request") run.send({ type: "interrupt" });
    assert.equal((await run.result).stopReason, "interrupted");
    assert.equal(resultOf(agent).output, "Cancelled: the user interrupted.");
  });

  test("a replayed call asks nothing", async () => {
    const agent = new Agent({ client: once(), tools: [asker()], askUser: () => ({ answers: [["Postgres"]] }), system: "s" });
    await agent.run("go");
    let asked = 0;
    const again = new Agent({ client: once(), tools: [asker()], askUser: () => (asked++, "client"), replay: { log: agent.log }, system: "s" });
    await again.run("go");
    assert.equal(asked, 0);
    assert.deepEqual(JSON.parse(again.log.find((e) => e.type === "tool_result").output), [{ answers: [["Postgres"]] }]);
  });
});
