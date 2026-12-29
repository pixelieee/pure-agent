// The checklist tool's reminders (session/checklist.ts): when the model works without a list, and when its list grows old.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";
import { checklistReminder, checklistTool } from "../dist/session/checklist.js";

const look = { name: "look", description: "look", permission: "read", inputSchema: { type: "object", properties: {} }, run: async () => "seen" };
const steps = (...status) => ({ steps: status.map((s, i) => ({ text: `step ${i}`, status: s })) });

/** What stands beside each message while there is no list. */
const BEGIN =
  /^If this takes more than one small change to files, or more than two calls, your first response has three parts: .* then `checklist`; then your first other call/;

/** After how many calls of `look` each reminder came; the one beside a message is checked, and left out. `calls`: what the model does turn by turn: a list, or a look. */
async function reminded(calls, prompts = 1) {
  let n = 0;
  const client = fakeClient(() => {
    const at = n++ % (calls.length + 1);
    if (at === calls.length) return { content: [text("done")] };
    const list = calls[at];
    return { stop_reason: "tool_use", content: [toolUse(`t${n}`, list ? "checklist" : "look", list ?? {})] };
  });
  const agent = new Agent({ client, tools: [look, checklistTool], hooks: checklistReminder(() => agent.log), system: "s" });
  for (let i = 0; i < prompts; i++) await agent.run("go");
  const { log } = agent;
  const beside = log.filter((e) => e.type === "hook" && e.event === "UserPromptSubmit");
  assert.equal(beside.length, prompts);
  for (const e of beside) assert.match(e.context, BEGIN);
  return log.flatMap((e, i) =>
    e.type === "hook" && !beside.includes(e)
      ? [[log.slice(0, i).filter((x) => x.type === "tool_result" && x.name === "look").length, e.context]]
      : [],
  );
}
const looks = (n) => Array.from({ length: n }, () => null);

test("three calls without a list: it is asked for one, once for each message", async () => {
  const all = await reminded(looks(6), 2);
  assert.deepEqual(
    all.map(([n]) => n),
    [3, 9],
  );
  assert.match(all[0][1], /sees no steps of this task yet.*`checklist` now/);
});

test("an open list from before is known after another message, also to a new process; one that was done is not asked to go on", () => {
  /** What is said at each of three calls after a message, in a conversation that has a list already. */
  const after = (status) => {
    const log = [
      { type: "user", content: "go" },
      { type: "model_response", message: { role: "assistant", content: [toolUse("t", "checklist", steps("done", status))] } },
    ];
    const hooks = checklistReminder(() => log);
    const run = (event, more) => hooks.find((h) => h.event === event).run({ event, agent: "agent", ...more })?.context;
    const first = run("UserPromptSubmit", {});
    return [first, ...[1, 2, 3].map(() => run("PostToolUse", { call: { name: "look", input: {} } }))];
  };
  assert.deepEqual(after("active"), [undefined, undefined, undefined, undefined]);
  assert.match(after("done")[0], BEGIN);
  assert.match(after("done")[3], /sees no steps of this task yet/);
});

test("without `narrate` the list is asked for and no words", () => {
  let talks = false;
  const begin = checklistReminder(
    () => [],
    () => talks,
  ).find((h) => h.event === "UserPromptSubmit");
  const said = () => begin.run({ event: "UserPromptSubmit", agent: "agent" }).context;
  assert.match(said(), /begin with `checklist`/);
  assert.doesNotMatch(said(), /sentence|text/);
  talks = true;
  assert.match(said(), BEGIN);
});

test("a list that was refused does not count as open", () => {
  const list = (id, ...status) => ({ type: "model_response", message: { role: "assistant", content: [toolUse(id, "checklist", steps(...status))] } });
  const result = (id, isError) => ({ type: "tool_result", id, name: "checklist", isError });
  const first = (log) =>
    checklistReminder(() => log)
      .find((h) => h.event === "UserPromptSubmit")
      .run({ event: "UserPromptSubmit", agent: "agent" })?.context;
  assert.match(first([list("a", "active"), result("a", true)]), BEGIN);
  assert.equal(first([list("a", "active"), result("a", false), list("b", "done"), result("b", true)]), undefined);
});

test("a sub-agent's calls bring no reminder", () => {
  const hooks = checklistReminder(() => []);
  const call = { name: "look", input: {} };
  const said = Array.from({ length: 14 }, () =>
    hooks.find((h) => h.event === "PostToolUse").run({ event: "PostToolUse", agent: "agent/explore#1", call }),
  );
  assert.deepEqual(said.filter(Boolean), []);
});

test("a list that is kept is not asked about; one that is not, after twelve calls; none once all is done", async () => {
  assert.deepEqual(await reminded([steps("active", "pending"), ...looks(8), steps("done", "active"), ...looks(8)]), []);
  const old = await reminded([steps("active", "pending"), ...looks(20)]);
  assert.deepEqual(
    old.map(([n]) => n),
    [12],
  );
  assert.match(old[0][1], /has not changed for 12 calls/);
  assert.deepEqual(await reminded([steps("done"), ...looks(20)]), []);
});
