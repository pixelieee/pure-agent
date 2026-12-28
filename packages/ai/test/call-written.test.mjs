// A tool call is told of when it is written, while the reply goes on: the same with each API format. No network.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { AnthropicProvider, ChatProvider, ResponsesProvider } from "@pure-agent/ai";
import { stubServer } from "../../../test/helpers.mjs";

const req = { model: "m", system: "s", messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 100, effort: "high", showThinking: false };
const LIST = '{"steps":["look"]}';
const written = { type: "call_written", name: "list", input: { steps: ["look"] } };

/** What a provider emits for a stream, and the message. */
async function sample(make, sse) {
  const stub = await stubServer(() => ({ sse }));
  const events = [];
  try {
    const message = await make(stub.url).sample(req, { signal: new AbortController().signal, emit: (e) => events.push(e) });
    return { events, calls: message.content.filter((b) => b.type === "tool_use").map((b) => b.name) };
  } finally {
    await stub.close();
  }
}

describe("a call that is written", () => {
  const chat = (url) => new ChatProvider({ name: "compat", baseURL: url, apiKey: "k", reasoningEffort: false, maxRetries: 0 });
  const part = (tool_calls, extra = {}) => ({ id: "c1", model: "m", choices: [{ index: 0, delta: { tool_calls }, ...extra }] });
  const begins = (index, name) => part([{ index, id: `id${index}`, type: "function", function: { name, arguments: "" } }]);
  const goesOn = (index, args) => part([{ index, function: { arguments: args } }]);
  const end = [part([], { finish_reason: "tool_calls" }), "[DONE]"];

  test("chat: with the beginning of the next call", async () => {
    const sse = [begins(0, "list"), goesOn(0, LIST.slice(0, 7)), goesOn(0, LIST.slice(7)), begins(1, "write"), goesOn(1, '{"path":"a"}'), ...end];
    assert.deepEqual(await sample(chat, sse), { events: [written], calls: ["list", "write"] });
  });

  test("chat: a call whose arguments are no JSON is not told of", async () => {
    const sse = [begins(0, "list"), goesOn(0, '{"steps":'), begins(1, "write"), goesOn(1, "{}"), ...end];
    assert.deepEqual(await sample(chat, sse), { events: [], calls: ["list", "write"] });
  });

  test("chat: calls that begin before their arguments come are not told of as empty", async () => {
    const sse = [begins(0, "list"), begins(1, "write"), goesOn(0, LIST), goesOn(1, '{"path":"a"}'), ...end];
    assert.deepEqual(await sample(chat, sse), { events: [], calls: ["list", "write"] });
  });

  test("responses: when its item is done and another begins; done twice is told once", async () => {
    const responses = (url) => new ResponsesProvider({ name: "openai", baseURL: url, apiKey: "k", maxRetries: 0 });
    const { events, calls } = await sample(responses, [
      { type: "response.output_item.added", output_index: 0, item: { type: "function_call", name: "list" } },
      { type: "response.output_item.done", output_index: 0, item: { type: "function_call", name: "list", arguments: LIST } },
      { type: "response.output_item.done", output_index: 0, item: { type: "function_call", name: "list", arguments: LIST } },
      { type: "response.output_item.added", output_index: 1, item: { type: "message" } },
      { type: "response.output_text.delta", output_index: 1, delta: "more" },
      { type: "response.completed", response: { id: "r", model: "m", usage: { input_tokens: 5, output_tokens: 2 } } },
    ]);
    assert.deepEqual(events, [written, { type: "text", delta: "more" }]);
    assert.deepEqual(calls, ["list"]);
  });

  test("anthropic: when its block has ended and another begins; not the last one, which may be cut", async () => {
    const anthropic = (url) =>
      new AnthropicProvider({ client: new Anthropic({ apiKey: "k", baseURL: url.replace(/\/v1$/, ""), maxRetries: 0 }), compat: true });
    const { events, calls } = await sample(anthropic, [
      {
        type: "message_start",
        message: {
          id: "m1",
          type: "message",
          role: "assistant",
          model: "m",
          content: [],
          stop_reason: null,
          usage: { input_tokens: 5, output_tokens: 0 },
        },
      },
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t1", name: "list", input: {} } },
      { type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: LIST } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "more" } },
      { type: "content_block_stop", index: 1 },
      { type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "t2", name: "write", input: {} } },
      { type: "content_block_delta", index: 2, delta: { type: "input_json_delta", partial_json: '{"path":"a","content":"hal' } },
      { type: "content_block_stop", index: 2 },
      { type: "message_delta", delta: { stop_reason: "max_tokens" }, usage: { output_tokens: 9 } },
      { type: "message_stop" },
    ]);
    assert.deepEqual(events, [written, { type: "text", delta: "more" }]);
    assert.deepEqual(calls, ["list", "write"]);
  });
});
