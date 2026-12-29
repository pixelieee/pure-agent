// The reminders to talk with the user (session/speech.ts): with each message, at once after a silent beginning, and after a long silence.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";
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
