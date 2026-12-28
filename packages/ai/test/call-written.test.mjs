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

  describe("anthropic", () => {
    const anthropic = (url) =>
      new AnthropicProvider({ client: new Anthropic({ apiKey: "k", baseURL: url.replace(/\/v1$/, ""), maxRetries: 0 }), compat: true });
    const start = {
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
    };
    const begins = (index, name) => ({
      type: "content_block_start",
      index,
      content_block: name ? { type: "tool_use", id: `t${index}`, name, input: {} } : { type: "text", text: "" },
    });
    const goesOn = (index, partial_json) => ({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } });
    const says = (index, text) => ({ type: "content_block_delta", index, delta: { type: "text_delta", text } });
    const ends = (index) => ({ type: "content_block_stop", index });
    const end = [{ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } }, { type: "message_stop" }];

    test("when its block has ended and another begins; not the one that ends the reply", async () => {
      const sse = [start, begins(0, "list"), goesOn(0, LIST), ends(0), begins(1), says(1, "more"), ends(1)];
      const { events, calls } = await sample(anthropic, [...sse, begins(2, "write"), goesOn(2, '{"path":"a"}'), ends(2), ...end]);
      assert.deepEqual(events, [written, { type: "text", delta: "more" }]);
      assert.deepEqual(calls, ["list", "write"]);
    });

    test("with its own input when the blocks of two calls overlap", async () => {
      const sse = [start, begins(0, "list"), begins(1, "shell"), goesOn(0, LIST), ends(0), begins(2), goesOn(1, '{"command":"x"}'), ends(1), ends(2)];
      assert.deepEqual((await sample(anthropic, [...sse, ...end])).events, [written]);
    });
  });
});
