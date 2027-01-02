// What the model is sent over a session: notices, image tool output, and a request prefix that never changes.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { isNotice, noticeBlock, toChatMessages, toResponsesInput } from "@pure-agent/ai";
import { Agent, fold, outputText } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";

const PNG = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } };
const look = { name: "look", description: "Look.", permission: "read", inputSchema: { type: "object", properties: {} }, run: async () => "seen" };
const shot = {
  name: "shot",
  description: "Screenshot.",
  permission: "read",
  inputSchema: { type: "object", properties: {} },
  run: async () => [text("the page"), PNG],
};

describe("notices", () => {
  test("a notice before a run joins the prompt's message", async () => {
    const client = fakeClient(() => ({ content: [text("ok")] }));
    const agent = new Agent({ client, tools: [], system: "sys" });
    agent.notice("AGENTS.md changed.", "agents-md");
    await agent.run("hi");
    assert.deepEqual(client.requests[0].messages, [
      { role: "user", content: [text("hi"), text('<notice source="agents-md">\nAGENTS.md changed.\n</notice>')] },
    ]);
    assert.deepEqual(
      agent.log.filter((e) => e.type === "notice"),
      [{ type: "notice", content: "AGENTS.md changed.", source: "agents-md" }],
    );
    // The log alone rebuilds it, so a resumed session sends the same bytes.
    assert.deepEqual(fold(agent.log), agent.history);
  });

  test("a notice sent mid-run goes after the turn's tool results; it doesn't keep a finishing run going", async () => {
    let run;
    const client = fakeClient((n) => {
      if (n === 1) {
        // The first request goes out before stream() returns: send once `run` is set.
        queueMicrotask(() => run.send({ type: "notice", content: "Hook says hello.", source: "hooks" }));
        return { stop_reason: "tool_use", content: [toolUse("t1", "look", {})] };
      }
      if (n === 2) run.send({ type: "notice", content: "Too late for this run." });
      return { content: [text("done")] };
    });
    const agent = new Agent({ client, tools: [look], system: "sys" });
    run = agent.stream("go");
    for await (const _ of run);
    const r = await run.result;
    assert.equal(r.turns, 2);
    const last = client.requests[1].messages.at(-1);
    assert.deepEqual(last, {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: "t1", content: "seen" }, noticeBlock("Hook says hello.", "hooks")],
    });
    // The notice that came during the last turn waits for the next run.
    assert.equal(agent.log.filter((e) => e.type === "notice").length, 1);
    await agent.run("again");
    assert.deepEqual(client.requests[2].messages.at(-1), { role: "user", content: [text("again"), noticeBlock("Too late for this run.")] });
  });

  test("a notice after an assistant turn is a user message of its own", () => {
    const messages = fold([
      { type: "user", content: "hi" },
      {
        type: "model_response",
        message: {
          id: "m",
          type: "message",
          role: "assistant",
          model: "x",
          content: [text("yo")],
          stop_reason: "pause_turn",
          usage: { input_tokens: 0, output_tokens: 0 },
        },
      },
      { type: "notice", content: "n" },
    ]);
    assert.deepEqual(messages.at(-1), { role: "user", content: [noticeBlock("n")] });
  });

  test("bad notices are refused", () => {
    const agent = new Agent({ client: fakeClient(() => ({ content: [] })), tools: [] });
    assert.throws(() => agent.notice(""), /non-empty/);
    assert.throws(() => agent.notice("x", 'a" onload="'), /Invalid notice source/);
    assert.throws(() => agent.notice(42), /non-empty/);
  });

  test("notices are not turn starts for providers that send reasoning back within a turn", () => {
    assert.ok(isNotice(noticeBlock("x", "hooks")));
    assert.ok(!isNotice(text("<notice> but not one")));
    const thinking = { type: "thinking", thinking: "plan", signature: "pure:chat" };
    const out = toChatMessages(
      {
        system: "s",
        tools: [],
        messages: [
          { role: "user", content: "before" },
          { role: "assistant", content: [thinking, text("yes")] },
          { role: "user", content: "go" },
          { role: "assistant", content: [thinking, toolUse("call_1_0", "look", {})] },
          { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1_0", content: "seen" }, noticeBlock("n")] },
          { role: "assistant", content: [thinking, text("ok")] },
        ],
      },
      { thinking: "turn" },
    );
    // The last two assistant turns belong to the turn "go" started, so both send their reasoning back.
    assert.deepEqual(
      out.filter((m) => m.role === "assistant").map((m) => m.reasoning_content),
      [undefined, "plan", "plan"],
    );
  });
});

describe("tool output blocks", () => {
  test("a tool's image reaches Anthropic as a block of its tool result and is logged as returned", async () => {
    const client = fakeClient((n) => (n === 1 ? { stop_reason: "tool_use", content: [toolUse("t1", "shot", {})] } : { content: [text("ok")] }));
    const agent = new Agent({ client, tools: [shot], system: "sys" });
    await agent.run("look");
    assert.deepEqual(client.requests[1].messages.at(-1).content, [{ type: "tool_result", tool_use_id: "t1", content: [text("the page"), PNG] }]);
    const result = agent.log.find((e) => e.type === "tool_result");
    assert.deepEqual(result.output, [text("the page"), PNG]);
    assert.equal(outputText(result.output), "the page\n[image]");
  });

  test("an output that is neither text nor text and image blocks is the tool's failure", async () => {
    const bad = { ...look, name: "bad", run: async () => [{ type: "tool_use", id: "x", name: "y", input: {} }] };
    const client = fakeClient((n) => (n === 1 ? { stop_reason: "tool_use", content: [toolUse("t1", "bad", {})] } : { content: [text("ok")] }));
    const agent = new Agent({ client, tools: [bad], system: "sys" });
    await agent.run("go");
    const result = agent.log.find((e) => e.type === "tool_result");
    assert.equal(result.isError, true);
    assert.match(result.output, /^Tool failed: the tool returned something other than text/);
  });

  test("OpenAI-style APIs get the text in the tool output and the images in a user message after it", () => {
    const messages = [
      { role: "user", content: "go" },
      { role: "assistant", content: [toolUse("call_1_0", "shot", {})] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "call_1_0", content: [text("the page"), PNG] }, noticeBlock("n")] },
    ];
    const url = `data:image/png;base64,${PNG.source.data}`;
    const chat = toChatMessages({ system: "s", tools: [], messages });
    assert.deepEqual(chat.slice(-2), [
      { role: "tool", tool_call_id: "call_1_0", content: "the page\n[image]" },
      {
        role: "user",
        content: [
          { type: "text", text: "Images from tool result call_1_0:" },
          { type: "image_url", image_url: { url } },
          { type: "text", text: noticeBlock("n").text },
        ],
      },
    ]);
    const responses = toResponsesInput({ system: "s", tools: [], messages });
    assert.deepEqual(responses.slice(-2), [
      { type: "function_call_output", call_id: "call_1_0", output: "the page\n[image]" },
      {
        role: "user",
        content: [
          { type: "input_text", text: "Images from tool result call_1_0:" },
          { type: "input_image", image_url: url },
          { type: "input_text", text: noticeBlock("n").text },
        ],
      },
    ]);
  });
});

describe("the request prefix", () => {
  test("system and tools never change, and every request starts with the previous one byte for byte", async () => {
    let run;
    const client = fakeClient((n) => {
      if (n === 1) {
        queueMicrotask(() => {
          run.send({ type: "steer", content: "also check b" });
          run.send({ type: "notice", content: "rules changed", source: "agents-md" });
        });
        return { stop_reason: "tool_use", content: [text("looking"), toolUse("t1", "look", {}), toolUse("t2", "shot", {})] };
      }
      if (n === 2) return { stop_reason: "tool_use", content: [toolUse("t3", "look", {})] };
      return { content: [text("done")] };
    });
    const agent = new Agent({ client, tools: [look, shot], system: "sys" });
    agent.notice("session started", "hooks");
    run = agent.stream("check a");
    for await (const _ of run);
    await run.result;
    agent.notice("between runs");
    await agent.run("next");
    const reqs = client.requests;
    assert.equal(reqs.length, 4);
    const fixed = (r) => JSON.stringify({ system: r.system, tools: r.tools, model: r.model, thinking: r.thinking, output_config: r.output_config });
    for (const r of reqs) assert.equal(fixed(r), fixed(reqs[0]));
    for (let i = 1; i < reqs.length; i++) {
      const before = reqs[i - 1].messages;
      assert.ok(reqs[i].messages.length > before.length);
      assert.equal(JSON.stringify(reqs[i].messages.slice(0, before.length)), JSON.stringify(before), `request ${i + 1} rewrote history`);
    }
  });
});
