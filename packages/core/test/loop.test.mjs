// The loop of a run: what stays in the conversation when an answer is cut off.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Agent } from "@pure-agent/core";
import { eventTokens, transcript } from "../dist/compaction.js";

/** A provider that says `texts` one after the other; a text in a list is said, and then the answer never ends. */
function provider(...answers) {
  const requests = [];
  return {
    name: "fake",
    requests,
    async sample(req, { signal, emit }) {
      requests.push(structuredClone(req.messages));
      const answer = answers.shift();
      const hangs = Array.isArray(answer);
      const said = hangs ? answer[0] : answer;
      if (said) emit({ type: "text", delta: said });
      if (hangs) await new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      const usage = { input_tokens: 1, output_tokens: 1 };
      return { id: "m", type: "message", role: "assistant", model: "m", content: [{ type: "text", text: said }], stop_reason: "end_turn", usage };
    },
  };
}

/** Run a prompt, and interrupt it once text has come. */
async function interrupted(agent, prompt) {
  const run = agent.stream(prompt);
  for await (const { event } of run) if (event.type === "text") run.send({ type: "interrupt" });
  return run.result;
}

const words = (messages) => messages.map((m) => [m.role, typeof m.content === "string" ? m.content : m.content.map((b) => b.text).join("|")]);

describe("an answer that is cut off", () => {
  test("by an interrupt: its text stays, and the next request has it", async () => {
    const api = provider(["I decided to use port 4711.\n"], "ok");
    const agent = new Agent({ provider: api, tools: [] });
    const r = await interrupted(agent, "pick a port");
    assert.equal(r.stopReason, "interrupted");
    assert.deepEqual(
      agent.log.filter((e) => e.type !== "done"),
      [
        { type: "user", content: "pick a port" },
        { type: "partial_response", text: "I decided to use port 4711." },
        { type: "notice", content: "The user interrupted your answer here.", source: "interrupt" },
      ],
    );
    await agent.run("use the port you just said");
    assert.deepEqual(words(api.requests[1]), [
      ["user", "pick a port"],
      ["assistant", "I decided to use port 4711."],
      ["user", '<notice source="interrupt">\nThe user interrupted your answer here.\n</notice>'],
      ["user", "use the port you just said"],
    ]);
    // A session that is loaded again sends the same.
    const later = provider("ok");
    await new Agent({ provider: later, tools: [], log: agent.log.slice(0, 4) }).run("use the port you just said");
    assert.deepEqual(later.requests[0], api.requests[1]);
  });

  test("by the time limit: the notice says so", async () => {
    const agent = new Agent({ provider: provider(["thinking about"]), tools: [], timeout: 50 });
    assert.equal((await agent.run("go")).stopReason, "timeout");
    assert.deepEqual(
      agent.log.slice(1, 3).map((e) => e.text ?? e.content),
      ["thinking about", "The time limit cut your answer off here."],
    );
  });

  test("before it said anything: nothing is added", async () => {
    const agent = new Agent({ provider: provider(["", 0]), tools: [] });
    const ctrl = new AbortController();
    const run = agent.stream("go", { signal: ctrl.signal });
    for await (const { event } of run) if (event.type === "user") ctrl.abort();
    assert.deepEqual(
      agent.log.map((e) => e.type),
      ["user", "done"],
    );
  });

  test("counts for the size of the conversation, and stands in the text that is summarized", () => {
    const event = { type: "partial_response", text: "port 4711" };
    assert.ok(eventTokens(event) > 0);
    assert.match(transcript([event], 0, 1, [], 1_000), /Assistant: port 4711/);
  });
});
