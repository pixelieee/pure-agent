// Agent.aside(): a side question on the conversation so far, sent as the next turn would be, never logged.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { Agent } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";

const look = { name: "look", description: "look", permission: "read", inputSchema: { type: "object" }, run: async () => "seen" };
const ask = (q) => [{ type: "text", text: q }];

describe("aside", () => {
  test("idle: the next turn's request plus the question; nothing logged", async () => {
    const client = fakeClient((n, p) =>
      n === 1
        ? { stop_reason: "tool_use", content: [toolUse("t1", "look", {})] }
        : { content: [text(p.messages.at(-1).content.at(-1).text === "why?" ? "because" : "done")] },
    );
    const agent = new Agent({ client, tools: [look], system: "s" });
    await agent.run("go");
    const log = JSON.stringify(agent.log);
    let streamed = "";
    const r = await agent.aside(ask("why?"), { onText: (t) => (streamed += t) });
    assert.equal(r.text, "because");
    assert.equal(streamed, "because");
    assert.deepEqual(r.tools, []);
    assert.equal(r.usage.cacheReadTokens, 50);
    assert.equal(JSON.stringify(agent.log), log, "nothing is logged");
    await agent.run("next");
    const [side, next] = client.requests.slice(2);
    // Same body as the next turn apart from the messages after the shared prefix.
    for (const k of ["model", "system", "tools", "thinking", "output_config", "cache_control"]) assert.deepEqual(side[k], next[k], k);
    assert.equal(side.tool_choice, undefined);
    const shared = next.messages.length - 1;
    assert.equal(JSON.stringify(side.messages.slice(0, shared)), JSON.stringify(next.messages.slice(0, shared)));
    assert.deepEqual(side.messages.at(-1), { role: "user", content: ask("why?") });
  });

  test("mid-run: calls without a result get a placeholder; the run goes on unchanged", async () => {
    let release;
    const slow = { ...look, name: "slow", run: () => new Promise((r) => (release = () => r("slow done"))) };
    const client = fakeClient((n) =>
      n === 1 ? { stop_reason: "tool_use", content: [toolUse("a", "look", {}), toolUse("b", "slow", {})] } : { content: [text("ok")] },
    );
    const agent = new Agent({ client, tools: [look, slow], system: "s" });
    const run = agent.run("go");
    while (!release) await new Promise((r) => setTimeout(r, 5));
    await agent.aside(ask("status?"));
    const side = client.requests[1];
    const results = side.messages.at(-2).content.filter((b) => b.type === "tool_result");
    assert.deepEqual(
      results.map((b) => [b.tool_use_id, typeof b.content === "string" ? b.content : b.content[0].text]),
      [
        ["a", "seen"],
        ["b", "No result yet: this call is still running or waiting for approval in the main conversation."],
      ],
    );
    release();
    assert.equal((await run).stopReason, "end_turn");
    assert.match(JSON.stringify(client.requests[2].messages), /slow done/);
    assert.doesNotMatch(JSON.stringify(agent.log), /status\?|No result yet/);
  });

  test("a tool call in the reply is named, never run; an aborted aside rejects", async () => {
    let ran = 0;
    const client = fakeClient((n) =>
      n === 1 ? { content: [text("hi")] } : { stop_reason: "tool_use", content: [toolUse("x", "look", {})], delay: n === 3 ? 500 : 0 },
    );
    const agent = new Agent({ client, tools: [{ ...look, run: async () => (ran++, "seen") }], system: "s" });
    await agent.run("go");
    const before = agent.log.length;
    const r = await agent.aside(ask("read it"));
    assert.deepEqual(r.tools, ["look"]);
    assert.equal(ran, 0);
    const ac = new AbortController();
    const p = agent.aside(ask("slow"), { signal: ac.signal });
    ac.abort();
    await assert.rejects(p);
    assert.equal(agent.log.length, before);
  });
});
