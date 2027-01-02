// The reminders to talk with the user (session/speech.ts): with each message, at once after a silent beginning, and after a long silence.
import assert from "node:assert/strict";
import { test } from "node:test";
import { noticeBlock } from "@pure-agent/ai";
import { Agent } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";
import { repliedNote } from "../dist/session/side-questions.js";
import { checklistReminder } from "../dist/session/checklist.js";
import { speechReminder } from "../dist/session/speech.js";

const look = { name: "look", description: "look", permission: "read", inputSchema: { type: "object", properties: {} }, run: async () => "seen" };

/** After how many responses each reminder came, without the one beside a message. `says`: for each response with a call, whether it has words too. */
async function reminded(says, prompts = 1) {
  let n = 0;
  const client = fakeClient(() => {
    const at = n++ % (says.length + 1);
    if (at === says.length) return { content: [text("done")] };
    return { stop_reason: "tool_use", content: [...(says[at] ? [text("Now this.")] : []), toolUse(`t${n}`, "look", {})] };
  });
  const agent = new Agent({ client, tools: [look], hooks: speechReminder(() => agent.log), system: "s" });
  for (let i = 0; i < prompts; i++) await agent.run("go");
  const { log } = agent;
  const beside = log.filter((e) => e.type === "hook" && e.event === "UserPromptSubmit");
  assert.equal(beside.length, prompts);
  for (const e of beside) assert.match(e.context, /^If this takes calls, answer first, before any call/);
  return log.flatMap((e, i) =>
    e.type === "hook" && !beside.includes(e) ? [[log.slice(0, i).filter((x) => x.type === "model_response").length, e.context]] : [],
  );
}
const at = (all) => all.map(([n]) => n);

test("a beginning without a word: it is asked for one at once, with each message, and again after four more", async () => {
  const all = await reminded([false, false, false, false, false], 2);
  assert.deepEqual(at(all), [1, 5, 7, 11]);
  assert.match(all[0][1], /^You have not answered the user's message yet/);
  assert.match(all[1][1], /read nothing from you for 5 responses/);
});

test("who talks is left alone until four responses have none", async () => {
  assert.deepEqual(at(await reminded([true, false, false, false])), []);
  assert.deepEqual(at(await reminded([true, false, false, false, false, true, false, false, false, false])), [5, 10]);
});

test("a message sent into a running task brings no words of its own from the reminders", () => {
  const hooks = [...speechReminder(() => []), ...checklistReminder(() => [])].filter((h) => h.event === "UserPromptSubmit");
  const said = (more) => hooks.map((h) => !!h.run({ event: "UserPromptSubmit", agent: "agent", ...more }));
  assert.deepEqual(said({}), [true, true]);
  assert.deepEqual(said({ steer: true }), [false, false]);
});

test("turned off it says nothing, and the next message or call counts when it is turned on again", () => {
  const log = [
    { type: "user", content: "go" },
    { type: "model_response", message: { role: "assistant", content: [toolUse("t", "look", {})] } },
  ];
  let on = false;
  const hooks = speechReminder(
    () => log,
    () => on,
  );
  const ask = () =>
    ["UserPromptSubmit", "PostToolUse"].map(
      (event) => !!hooks.find((h) => h.event === event).run({ event, agent: "agent", call: { name: "look", input: {} } }),
    );
  assert.deepEqual(ask(), [false, false]);
  on = true;
  assert.deepEqual(ask(), [true, true]);
});

test("a sub-agent's calls bring no reminder", () => {
  const log = [
    { type: "user", content: "go" },
    { type: "model_response", message: { role: "assistant", content: [toolUse("t", "look", {})] } },
  ];
  const { run } = speechReminder(() => log).find((h) => h.event === "PostToolUse");
  const call = { name: "look", input: {} };
  assert.equal(run({ event: "PostToolUse", agent: "agent/explore#1", call }), undefined);
  assert.ok(run({ event: "PostToolUse", agent: "agent", call }));
});

/** How the reminder after each response begins, for a log that grows by these events. */
function asksFor(events) {
  const log = [];
  const { run } = speechReminder(() => log).find((h) => h.event === "PostToolUse");
  const all = [];
  for (const e of events) {
    log.push(e);
    if (e.type === "model_response")
      all.push(run({ event: "PostToolUse", agent: "agent", call: { name: "look", input: {} } })?.context?.slice(0, 26));
  }
  return all;
}
const user = (content) => ({ type: "user", content });
const silent = { type: "model_response", message: { role: "assistant", content: [toolUse("t", "look", {})] } };
const ANSWER = "You have not answered the ";
const LONG = "The user has read nothing ";

test("a message that was answered beside the task is not said to be unanswered; a long silence after it still counts", () => {
  const steer = user([noticeBlock(repliedNote("On it."), "reply"), text("rename it too")]);
  assert.deepEqual(asksFor([user("go"), silent, steer, silent, silent, silent, silent]), [ANSWER, undefined, undefined, undefined, LONG]);
  assert.deepEqual(asksFor([user("go"), silent, user("rename it too"), silent]), [ANSWER, ANSWER]);
});

test("a message sent into the task is reminded of alike, wherever it comes", () => {
  for (const before of [1, 2, 3, 4, 5, 6]) {
    const all = asksFor([user("go"), ...Array(before).fill(silent), user("and this"), silent, silent]);
    assert.deepEqual(all.slice(-2), [ANSWER, undefined], `after ${before}`);
  }
});

test("a question to the user counts as a word, one that was refused does not", () => {
  const question = { type: "model_response", message: { role: "assistant", content: [toolUse("q", "ask_user", {})] } };
  const result = (isError) => ({ type: "tool_result", id: "q", name: "ask_user", isError });
  assert.deepEqual(asksFor([user("go"), question, result(false), silent]), [undefined, undefined]);
  assert.deepEqual(asksFor([user("go"), silent, question, result(true), silent, silent]).at(-1), LONG);
});
