// The repeat guard: notices at 3, 5, 8 and 12 repeats of the same call and result, a stop on the 13th.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Agent } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";
import { repeatGuard } from "../dist/session/repeat-guard.js";

const look = (run = async () => "the same page") => ({
  name: "look",
  description: "look",
  permission: "read",
  inputSchema: { type: "object", properties: { path: { type: "string" }, n: { type: "number" } }, required: ["path"] },
  run,
});
/** A model that calls `name` with `input(n)` on every turn until turn `until`, then says "done". */
const looping = (input, until = Number.POSITIVE_INFINITY, name = "look") =>
  fakeClient((n) => (n < until ? { stop_reason: "tool_use", content: [toolUse(`t${n}`, name, input(n))] } : { content: [text("done")] }));
const notices = (agent) =>
  agent.log.filter((e) => e.type === "hook" && e.name === "repeat-guard").map((e) => (e.stop ? `stop:${e.stop}` : e.context.match(/(\d+) /)[1]));
/** The repeat count each notice was given at: the tool result just before it. */
const noticeAt = (agent) =>
  agent.log
    .map((e, i) => (e.type === "hook" && e.name === "repeat-guard" ? agent.log.slice(0, i).filter((x) => x.type === "tool_result").length : null))
    .filter((x) => x !== null);

describe("repeat guard", () => {
  test("notices come at 3, 5, 8 and 12; the run stops on the 13th, after the result is in", async () => {
    const client = looping(() => ({ path: "a" }));
    const agent = new Agent({ client, tools: [look()], hooks: repeatGuard(), system: "s" });
    const r = await agent.run("go");
    assert.equal(r.stopReason, "blocked");
    assert.equal(client.requests.length, 13, "no request after the stop");
    assert.deepEqual(noticeAt(agent), [3, 5, 8, 12, 13]);
    assert.match(notices(agent).at(-1), /^stop:`look` returned the same result for the same input 13 times in a row\.$/);
    const texts = agent.log.filter((e) => e.type === "hook" && e.context).map((e) => e.context);
    assert.match(texts[0], /^The last 3 `look` calls had the same input and returned the same result/);
    assert.match(texts[1], /5 times in a row \(input: `\{"path":"a"\}`\)/);
    assert.match(texts[3], /12 times in a row\. If the next call is the same again, the run stops\. Answer now instead/);
  });

  test("checklist calls between the same calls neither count nor break the row (#263)", async () => {
    const checklist = { ...look(), name: "checklist" };
    const client = fakeClient((n) => ({
      stop_reason: "tool_use",
      content: [toolUse(`c${n}`, "checklist", { path: "list", n }), toolUse(`t${n}`, "look", { path: "a" })],
    }));
    const agent = new Agent({ client, tools: [look(), checklist], hooks: repeatGuard({ exempt: ["other"] }), system: "s" });
    const r = await agent.run("go");
    assert.equal(r.stopReason, "blocked");
    assert.equal(client.requests.length, 13);
  });

  test("the notice follows the tool result in the same message, so every request starts with the one before", async () => {
    const client = looping(() => ({ path: "a" }), 5);
    const agent = new Agent({ client, tools: [look()], hooks: repeatGuard(), system: "s" });
    await agent.run("go");
    const msg = client.requests[3].messages.at(-1);
    assert.deepEqual(
      msg.content.map((b) => b.type),
      ["tool_result", "text"],
    );
    assert.match(msg.content[1].text, /^<notice source="hook">\nThe last 3 `look` calls/);
    for (let i = 1; i < client.requests.length; i++) {
      const before = JSON.stringify(client.requests[i - 1].messages).slice(0, -1); // without the closing ]
      assert.ok(JSON.stringify(client.requests[i].messages).startsWith(before), `request ${i}`);
    }
  });

  test("the same input with a new result, or a different call, starts over; key order doesn't matter", async () => {
    let i = 0;
    const progress = new Agent({
      client: looping(() => ({ path: "a" }), 10),
      tools: [look(async () => `line ${i++}`)],
      hooks: repeatGuard(),
      system: "s",
    });
    await progress.run("go");
    assert.deepEqual(notices(progress), [], "a poll whose output changes is never flagged");
    const alternating = new Agent({ client: looping((n) => ({ path: n % 2 ? "a" : "b" }), 10), tools: [look()], hooks: repeatGuard(), system: "s" });
    await alternating.run("go");
    assert.deepEqual(notices(alternating), []);
    const reordered = new Agent({
      client: looping((n) => (n % 2 ? { path: "a", n: 1 } : { n: 1, path: "a" }), 4),
      tools: [look()],
      hooks: repeatGuard(),
      system: "s",
    });
    await reordered.run("go");
    assert.deepEqual(noticeAt(reordered), [3]);
  });

  test("what a shell command is said to be for does not make it another command", async () => {
    const shell = { ...look(), name: "shell", inputSchema: { type: "object", properties: {} } };
    const agent = new Agent({
      client: looping((n) => ({ description: `try ${n}`, command: "npm test" }), 4, "shell"),
      tools: [shell],
      hooks: repeatGuard(),
      system: "s",
    });
    await agent.run("go");
    assert.deepEqual(noticeAt(agent), [3]);
  });

  test("failed and refused calls count: the same invalid call three times gets a notice", async () => {
    const agent = new Agent({ client: looping(() => ({ wrong: 1 }), 4), tools: [look()], hooks: repeatGuard(), system: "s" });
    await agent.run("go");
    assert.deepEqual(noticeAt(agent), [3]);
  });

  test("a new prompt starts over; exempt tools are transparent; resetAfter clears", async () => {
    const agent = new Agent({ client: looping(() => ({ path: "a" }), 3), tools: [look()], hooks: repeatGuard(), system: "s" });
    await agent.run("go");
    await agent.run("again");
    assert.deepEqual(notices(agent), [], "2 + 2 calls across two prompts");
    const exempt = new Agent({ client: looping(() => ({ path: "a" }), 5), tools: [look()], hooks: repeatGuard({ exempt: ["look"] }), system: "s" });
    await exempt.run("go");
    assert.deepEqual(notices(exempt), []);
    const reset = new Agent({
      client: looping(() => ({ path: "a" }), 8),
      tools: [look()],
      hooks: repeatGuard({ resetAfter: ["look"] }),
      system: "s",
    });
    await reset.run("go");
    assert.deepEqual(notices(reset), []);
  });

  test("options: stopAt false never stops; bad numbers throw", async () => {
    const agent = new Agent({ client: looping(() => ({ path: "a" }), 16), tools: [look()], hooks: repeatGuard({ stopAt: false }), system: "s" });
    assert.equal((await agent.run("go")).stopReason, "end_turn");
    assert.doesNotMatch(agent.log.filter((e) => e.type === "hook").at(-1).context, /the run stops/);
    assert.throws(() => repeatGuard({ notices: [5, 3] }), /ascending/);
    assert.throws(() => repeatGuard({ notices: [1] }), /2 or more/);
    assert.throws(() => repeatGuard({ stopAt: 12 }), /above the last notice/);
  });
});
