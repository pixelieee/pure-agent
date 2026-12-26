// Tool call ids (call-ids.ts): one of its own for each call, whatever the model API sends.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Agent, fold, ToolError } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";

const PATHS = ["agent/worker#1", "agent/worker#2"];

/** A lead that starts two sub-agents at once; each calls `look` with its own task as the target, as `call_1_0`. */
function setup(over = {}) {
  const looked = [];
  const requests = [];
  const look = {
    name: "look",
    description: "look",
    permission: "read",
    inputSchema: { type: "object", properties: { at: { type: "string" } }, required: ["at"] },
    run: async ({ at }) => (looked.push(at), `saw ${at}`),
  };
  const client = fakeClient((_, params) => {
    requests.push(structuredClone(params.messages));
    const [first] = params.messages;
    const task = typeof first.content === "string" ? first.content : first.content[0].text;
    return params.messages.length === 1
      ? { stop_reason: "tool_use", content: [toolUse("call_1_0", "look", { at: task })] }
      : { content: [text("ok")] };
  });
  const worker = new Agent({ client, tools: [look] }).asTool({ name: "worker", description: "d" });
  const lead = new Agent({
    client: fakeClient((n) =>
      n === 1
        ? { stop_reason: "tool_use", content: ["a", "b"].map((task, i) => toolUse(`call_1_${i}`, "worker", { task })) }
        : { content: [text("done")] },
    ),
    tools: [worker],
    canUseTool: "ask",
    ...over,
  });
  return { lead, looked, requests };
}

describe("tool call ids of sub-agents", () => {
  test("each answer to an approval is for one call", async () => {
    const hooks = [{ name: "ask", event: "PreToolUse", run: (i) => (i.call.name === "look" ? { ask: "look?" } : undefined) }];
    const { lead, looked } = setup({ hooks });
    const run = lead.stream("go");
    const asked = [];
    const answers = [];
    for await (const { agent, event } of run) {
      if (event.type === "approval") answers.push([agent, event.id, event.allow]);
      // Both wait before either is answered: yes to the first, no to the second.
      if (event.type === "approval_request" && asked.push({ agent, ...event }) === 2)
        asked.forEach((e, i) => run.send({ type: "approve", id: e.id, allow: i === 0 }));
    }
    await run.result;
    assert.deepEqual(asked.map((e) => e.agent).sort(), PATHS);
    assert.deepEqual(looked, [asked[0].input.at]);
    assert.deepEqual(answers, [
      [asked[0].agent, asked[0].id, true],
      [asked[1].agent, asked[1].id, false],
    ]);
  });

  test("events, gates and hooks agree on an id; the model gets the one its API gave", async () => {
    const seen = { hook: new Set(), gate: new Set() };
    const hooks = [
      { name: "ids", event: "PreToolUse", run: (i) => (i.call.name === "look" ? (seen.hook.add(i.call.id), { ask: "look?" }) : undefined) },
      { name: "after", event: "PostToolUse", run: (i) => (i.call.name === "look" ? (seen.hook.add(i.call.id), { context: "noted" }) : undefined) },
    ];
    const { lead, requests } = setup({ hooks, canUseTool: (call) => (seen.gate.add(call.id), true) });
    const events = [];
    await lead.run("go", { onEvent: (e) => events.push(e) });
    const ids = PATHS.map((path) => {
      const own = events.filter((e) => e.agent === path).map((e) => e.event);
      const named = own.filter((e) => ["tool_call", "approval", "tool_result", "hook"].includes(e.type)).map((e) => e.id);
      assert.ok(named.length >= 4);
      assert.equal(new Set(named).size, 1, `one id: ${named}`);
      assert.match(named[0], /^[^<>:"/\\|?*]+$/, "a hook can name a file after it, on Windows too");
      // Its events still make a conversation: each result belongs to a call.
      const blocks = fold(own.filter((e) => ["user", "model_response", "tool_result"].includes(e.type))).flatMap((m) =>
        Array.isArray(m.content) ? m.content : [],
      );
      assert.equal(blocks.find((b) => b.type === "tool_use").id, named[0]);
      assert.equal(blocks.find((b) => b.type === "tool_result").tool_use_id, named[0]);
      return named[0];
    });
    assert.notEqual(ids[0], ids[1]);
    assert.deepEqual([...seen.hook].sort(), [...ids].sort());
    assert.deepEqual([...seen.gate].sort(), [...ids].sort());
    const sent = requests.flat().flatMap((m) => (Array.isArray(m.content) ? m.content : []));
    assert.deepEqual([...new Set(sent.flatMap((b) => b.id ?? b.tool_use_id ?? []))], ["call_1_0"]);
    // The lead's own calls keep theirs.
    assert.deepEqual(
      events.filter((e) => e.agent === "agent" && e.event.type === "tool_call").map((e) => e.event.id),
      ["call_1_0", "call_1_1"],
    );
  });
});

/** An agent whose model makes these calls (`[id, at]`), a list per turn, and answers "ok" after them. */
function calling(turns, over = {}) {
  const ran = [];
  const requests = [];
  const note = {
    name: "note",
    description: "note",
    permission: "exec",
    inputSchema: { type: "object" },
    run: async ({ at }) => (ran.push(at), `noted ${at}`),
  };
  const client = fakeClient((n, params) => {
    requests.push(structuredClone(params.messages));
    const calls = turns[n - 1];
    return calls ? { stop_reason: "tool_use", content: calls.map(([id, at]) => toolUse(id, "note", { at })) } : { content: [text("ok")] };
  });
  return { agent: new Agent({ client, tools: [note], ...over }), ran, requests };
}
const callsOf = (log) => log.flatMap((e) => (e.type === "model_response" ? e.message.content.filter((b) => b.type === "tool_use") : []));
/** Run a task; `answer(event, send)` gets each request for approval. */
async function answering(agent, answer) {
  const run = agent.stream("go");
  for await (const { event } of run) if (event.type === "approval_request") answer(event, run.send);
  return run.result;
}

describe("tool call ids of a conversation", () => {
  test("an id that is not plain, or that a call had before, is replaced in the log, the events and the next request", async () => {
    const given = [
      ["w1:c", 1],
      ["#1#c", 2],
      ["w1#1#c", 3],
      ["", 4],
      ["a", 5],
      ["a", 6],
      ["call_1_0", 7],
    ];
    const { agent, ran, requests } = calling([
      given,
      [
        ["a", 8],
        ["b-B_2", 9],
      ],
    ]);
    const events = [];
    await agent.run("go", { onEvent: (e) => events.push(e.event) });
    const calls = callsOf(agent.log);
    const ids = calls.map((c) => c.id);
    for (const id of ids) assert.match(id, /^[A-Za-z0-9_-]+$/);
    assert.equal(new Set(ids).size, 9);
    assert.deepEqual([ids[4], ids[6], ids[8]], ["a", "call_1_0", "b-B_2"], "the others keep theirs");
    assert.deepEqual(ran, [1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const results = agent.log.filter((e) => e.type === "tool_result");
    assert.deepEqual(
      results.map((e) => [e.id, e.output]),
      calls.map((c) => [c.id, `noted ${c.input.at}`]),
    );
    assert.deepEqual(
      events.filter((e) => e.type === "tool_call").map((e) => e.id),
      ids,
    );
    const sent = requests.at(-1).flatMap((m) => (Array.isArray(m.content) ? m.content : []));
    assert.deepEqual(
      sent.flatMap((b) => (b.type === "tool_use" ? [b.id] : [])),
      ids,
    );
    assert.deepEqual(
      sent.flatMap((b) => (b.type === "tool_result" ? [b.tool_use_id] : [])),
      ids,
    );
  });

  test("an answer is for one call, however often the id comes: in a turn, in the next, after a reset or on a saved log", async () => {
    const twice = (turns) => calling(turns, { canUseTool: "ask" });
    for (const turns of [
      [
        [
          ["t", 1],
          ["t", 2],
        ],
      ],
      [[["t", 1]], [["t", 2]]],
    ]) {
      const { agent, ran } = twice(turns);
      const asked = [];
      await answering(agent, (e, send) => {
        asked.push(e.id);
        send({ type: "approve", id: asked[0], allow: true });
        if (e.input.at === 2) send({ type: "approve", id: e.id, allow: false });
      });
      assert.deepEqual([ran, new Set(asked).size], [[1], 2]);
    }
    for (const next of [(a) => (a.reset(), a), (a) => a.fork(), (a) => a.fork({ log: [] }), (a) => a.fork({ log: a.log }), (a) => a.continueWith()]) {
      const { agent, ran } = twice([[["t", 1]], undefined, [["t", 2]]]);
      let first;
      await answering(agent, (e, send) => send({ type: "approve", id: (first = e.id), allow: true }));
      await answering(next(agent), (e, send) => {
        send({ type: "approve", id: first, allow: true });
        send({ type: "approve", id: e.id, allow: false });
      });
      assert.deepEqual(ran, [1], String(next));
    }
  });

  test("a saved conversation with other ids goes on as it is", async () => {
    const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
    const response = (...ids) => ({
      type: "model_response",
      message: {
        id: "m",
        type: "message",
        role: "assistant",
        model: "x",
        content: ids.map((id) => toolUse(id, "note", { at: 0 })),
        stop_reason: "tool_use",
        usage,
      },
    });
    const result = (id) => ({ type: "tool_result", id, name: "note", output: "old", isError: false });
    const log = [{ type: "user", content: "before" }, response("w1:c"), result("w1:c"), response("t"), result("t"), response("t"), result("t")];
    const { agent, requests } = calling(
      [
        [
          ["t", 1],
          ["w1:c", 2],
        ],
      ],
      { log },
    );
    await agent.run("go");
    assert.deepEqual(agent.log.slice(0, log.length), log);
    assert.deepEqual(requests[0].slice(0, 7), fold(log));
    const ids = callsOf(agent.log).map((c) => c.id);
    assert.deepEqual(ids.slice(0, 3), ["w1:c", "t", "t"]);
    assert.equal(new Set(ids).size, 4, "the new calls have new ids");
  });

  test("the ids of a replayed turn, and of a run with a path, count as used", async () => {
    const first = calling([[["t", 1]]]);
    await first.agent.run("go");
    const { agent } = calling([[["t", 2]]], { replay: { log: first.agent.log } });
    await agent.run("go");
    await agent.run("go on");
    assert.equal(new Set(callsOf(agent.log).map((c) => c.id)).size, 2);
    // The recorded log ends in the middle of a run with a path, which goes on live.
    const cut = first.agent.log.slice(0, first.agent.log.findIndex((e) => e.type === "tool_result") + 1);
    const going = calling([[["t", 2]]], { replay: { log: cut } });
    await going.agent.run("go", { path: "agent/x" });
    assert.equal(new Set(callsOf(going.agent.log).map((c) => c.id)).size, 2);
    const own = calling([[["t", 1]], undefined, [["t", 2]]]);
    await own.agent.run("go", { path: "agent/x" });
    await own.agent.run("go on");
    assert.equal(new Set(callsOf(own.agent.log).map((c) => c.id)).size, 2);
  });

  test("the result of a run with a path names a denied call as its events do", async () => {
    const { agent } = calling([[["t", 1]]], { canUseTool: () => false });
    const events = [];
    const { denied } = await agent.run("go", { path: "agent/x", onEvent: (e) => events.push(e.event) });
    assert.equal(denied[0].id, events.find((e) => e.type === "tool_call").id);
    assert.deepEqual(denied, events.find((e) => e.type === "done").denied);
    assert.equal(agent.log.find((e) => e.type === "done").denied[0].id, "t");
  });

  test("two questions of one turn each get their own answer", async () => {
    const heard = [];
    const quiz = {
      name: "note",
      description: "quiz",
      permission: "read",
      inputSchema: { type: "object" },
      run: async ({ at }, ctx) => {
        const answer = await ctx.ask([{ question: at, header: "h", options: [{ label: "yes" }, { label: "no" }] }]);
        if ("dismissed" in answer) throw new ToolError("dismissed");
        heard.push([at, answer.answers[0]]);
        return "ok";
      },
    };
    const { agent } = calling(
      [
        [
          ["q", "One?"],
          ["q", "Two?"],
        ],
      ],
      { tools: [quiz], askUser: () => "client" },
    );
    const run = agent.stream("go");
    const asked = [];
    for await (const { event } of run) {
      if (event.type !== "question_request" || asked.push(event) < 2) continue;
      assert.notEqual(asked[0].id, asked[1].id);
      for (const e of asked) run.send({ type: "answer", id: e.id, answers: [[e.questions[0].question === "One?" ? "yes" : "no"]] });
    }
    await run.result;
    assert.deepEqual(heard.sort(), [
      ["One?", ["yes"]],
      ["Two?", ["no"]],
    ]);
  });
});
