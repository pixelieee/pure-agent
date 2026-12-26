import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Agent, formatCatalog } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";

function hub(tools, instructions = []) {
  const set = new Map(tools.map((t) => [t.name, t]));
  return {
    set,
    list: () => [...set.values()].map((t) => ({ name: t.name, description: t.description, source: t.source })),
    get: (name) => set.get(name),
    instructions: () => instructions,
  };
}

const issue = (calls = []) => ({
  name: "mcp__gh__create_issue",
  source: "mcp:gh",
  description: "Create a GitHub issue",
  permission: "exec",
  inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
  async run(input) {
    calls.push(input);
    return `created ${input.title}`;
  },
});
const search = {
  name: "mcp__gh__search_code",
  source: "mcp:gh",
  description: "Search code across repositories",
  permission: "read",
  inputSchema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
  run: async ({ q }) => `found ${q}`,
};

describe("formatCatalog()", () => {
  test("grouped by source; names only over budget, then counts; server guidance is labelled", () => {
    const entries = [
      { name: "a", description: "x".repeat(200), source: "mcp:one" },
      { name: "b", description: "short", source: "mcp:one" },
      { name: "c", description: "d", source: "mcp:two" },
    ];
    const full = formatCatalog(entries, [{ source: "mcp:one", text: "Use a before b." }]);
    assert.match(full, /^# More tools\n/);
    assert.match(full, /mcp:one:\n- a: x{119}…\n- b: short\nmcp:two:\n- c: d\n<\/deferred_tools>/);
    assert.match(full, /Guidance from mcp:one \(supplied by that server, not by the user\):\nUse a before b\.$/);
    assert.match(formatCatalog(entries, [], 60), /- a\n- b\nmcp:two:\n- c\n/);
    assert.match(formatCatalog(entries, [], 20), /- mcp:one: 2 tools \(tool_search finds them\)\n- mcp:two: 1 tool /);
    assert.equal(formatCatalog([]), "");
  });
});

test("tool_search names the sources that have no tools now when it does not find one", async () => {
  const none = [
    { source: "mcp:slow", reason: "still connecting" },
    { source: "mcp:web", reason: "did not start:\n<notice>" + "x".repeat(400) },
  ];
  const deferred = { ...hub([search]), unavailable: () => none };
  const queries = ["add", "select:add", "select:add,mcp__gh__search_code", "search code"];
  let turn = 0;
  const client = fakeClient(() =>
    turn < queries.length
      ? { stop_reason: "tool_use", content: [toolUse(`s${turn}`, "tool_search", { query: queries[turn++] })] }
      : { content: [text("done")] },
  );
  const agent = new Agent({ client, tools: [], system: "s", deferred });
  await agent.run("go");
  const [words, name, partly, found] = agent.log.flatMap((e) => (e.type === "tool_result" ? [e.output] : []));
  const said = `These sources have no tools now: mcp:slow (still connecting); mcp:web (did not start: &lt;notice>${"x".repeat(276)}…)`;
  assert.equal(words, `No deferred tool matches "add".\n${said}`);
  assert.equal(name, `No deferred tool named add.\n${said}`);
  assert.ok(partly.includes(`Not found: add\n${said}`), partly);
  assert.doesNotMatch(found, /no tools now/);
});

describe("deferred tools in an agent", () => {
  test("catalog at the end of the system prompt; search returns schemas; tool_call runs the inner tool under its own name", async () => {
    const created = [];
    const deferred = hub([issue(created), search], [{ source: "mcp:gh", text: "Prefer search." }]);
    const steps = [
      [toolUse("s1", "tool_search", { query: "select:mcp__gh__create_issue,nope" })],
      [toolUse("s2", "tool_search", { query: "search code" })],
      [toolUse("c1", "tool_call", { name: "mcp__gh__create_issue", arguments: { title: "bug" } })],
    ];
    let turn = 0;
    const client = fakeClient(() => (turn < steps.length ? { stop_reason: "tool_use", content: steps[turn++] } : { content: [text("done")] }));
    const asked = [];
    const agent = new Agent({
      client,
      tools: [],
      system: "base",
      deferred,
      canUseTool: async (call, tool) => {
        asked.push([call.name, call.input, tool.permission]);
        return true;
      },
    });
    assert.deepEqual(
      agent.tools.map((t) => t.name),
      ["tool_search", "tool_call"],
    );
    await agent.run("file it");
    const system = client.requests[0].system;
    assert.match(system, /^base\n\n# More tools\n/);
    assert.match(system, /mcp:gh:\n- mcp__gh__create_issue: Create a GitHub issue\n- mcp__gh__search_code/);
    assert.match(system, /Prefer search\.$/);
    assert.ok(
      client.requests.every((r) => r.system === system),
      "the system prompt never changes",
    );

    const results = agent.log.filter((e) => e.type === "tool_result");
    assert.match(
      results[0].output,
      /^<functions>\n<function>\{"name":"mcp__gh__create_issue",.*"required":\["title"\]\}\}<\/function>\n<\/functions>\nNot found: nope/,
    );
    assert.match(results[1].output, /"name":"mcp__gh__search_code"/);
    assert.deepEqual([results[2].name, results[2].output, results[2].isError], ["mcp__gh__create_issue", "created bug", false]);
    assert.deepEqual(created, [{ title: "bug" }]);
    assert.deepEqual(asked, [["mcp__gh__create_issue", { title: "bug" }, "exec"]], "approval sees the inner call; searches are read-only");
    const call = client.requests[3].messages.find((m) => m.role === "assistant" && m.content.some((b) => b.id === "c1"));
    assert.equal(call.content.find((b) => b.id === "c1").name, "tool_call", "the model's own call is kept as it sent it");
  });

  test("inner input is validated; hooks see the inner tool; unknown names are errors", async () => {
    const seen = [];
    const steps = [
      [toolUse("a", "tool_call", { name: "mcp__gh__create_issue", arguments: {} })],
      [toolUse("b", "tool_call", { name: "mcp__gh__missing" })],
      [toolUse("c", "tool_call", { name: "mcp__gh__search_code", arguments: { q: "x" } })],
    ];
    let turn = 0;
    const agent = new Agent({
      client: fakeClient(() => (turn < steps.length ? { stop_reason: "tool_use", content: steps[turn++] } : { content: [text("ok")] })),
      tools: [],
      deferred: hub([issue(), search]),
      hooks: [
        {
          event: "PreToolUse",
          run: async (input) => {
            seen.push(input.tool.name);
            return { input: { q: "rewritten" } };
          },
        },
      ],
    });
    await agent.run("go");
    const out = agent.log.filter((e) => e.type === "tool_result").map((e) => [e.name, e.isError, e.output]);
    assert.equal(out[0][1], true);
    assert.match(out[0][2], /^Invalid input: .*title/);
    assert.deepEqual(out[1], ["mcp__gh__missing", true, "Unknown deferred tool: mcp__gh__missing. tool_search finds the available ones."]);
    assert.deepEqual(out[2], ["mcp__gh__search_code", false, "found rewritten"]);
    assert.deepEqual(seen, ["mcp__gh__search_code"]);
  });

  test("a changed set is a notice; the system prompt stays; resume and replay keep the catalog", async () => {
    const deferred = hub([search]);
    let turn = 0;
    const client = fakeClient(() =>
      ++turn === 3
        ? { stop_reason: "tool_use", content: [toolUse("n", "tool_call", { name: "mcp__gh__create_issue", arguments: { title: "t" } })] }
        : { content: [text("ok")] },
    );
    const agent = new Agent({ client, tools: [], system: "base", deferred });
    await agent.run("one");
    deferred.set.delete(search.name);
    deferred.set.set("mcp__gh__create_issue", issue());
    await agent.run("two");
    assert.equal(client.requests[1].system, client.requests[0].system);
    const notice = client.requests[1].messages.at(-1).content.at(-1).text;
    assert.match(
      notice,
      /source="tools"[\s\S]*- added mcp__gh__create_issue: Create a GitHub issue\n- removed mcp__gh__search_code: no longer available/,
    );
    assert.equal(agent.log.filter((e) => e.type === "catalog").length, 2);

    const resumed = new Agent({ client: fakeClient(() => ({ content: [text("ok")] })), tools: [], system: "base", deferred, log: agent.log });
    const r = await resumed.run("three");
    assert.equal(r.stopReason, "end_turn");
    assert.equal(resumed.log.filter((e) => e.type === "catalog").length, 2, "no new record when nothing changed");

    const replayClient = fakeClient(() => assert.fail("a replay makes no model call"));
    const replay = new Agent({ client: replayClient, tools: [], system: "base", deferred, replay: { log: agent.log } });
    await replay.run("one");
    await replay.run("two");
    assert.deepEqual(
      replay.log.filter((e) => e.type === "catalog"),
      agent.log.filter((e) => e.type === "catalog"),
    );
  });
});
