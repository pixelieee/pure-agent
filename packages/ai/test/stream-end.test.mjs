// A stream that ends before the protocol says the response is over is an error, not a shorter answer. No network.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { AnthropicProvider, ChatProvider, ProviderError, ResponsesProvider } from "@pure-agent/ai";
import { stubServer } from "../../../test/helpers.mjs";

const req = { model: "m", system: "s", messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 100, effort: "high", showThinking: false };
const ctx = () => ({ signal: new AbortController().signal, emit() {} });
const textOf = (m) => m.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
const truncated = (provider) => (err) =>
  err instanceof ProviderError &&
  err.message === `${provider}: the stream ended before the response was complete` &&
  err.status === undefined &&
  err.retryable === true;

/** Sample once from a stub that replays `sse`, then close it. */
async function sample(make, sse) {
  const stub = await stubServer(() => ({ sse }));
  try {
    return await make(stub.url).sample(req, ctx());
  } finally {
    await stub.close();
  }
}

describe("stream end", () => {
  const chat = (url) => new ChatProvider({ name: "compat", baseURL: url, apiKey: "k", reasoningEffort: false, maxRetries: 0 });
  const part = (d, extra = {}) => ({ id: "c1", model: "m", choices: [{ index: 0, delta: d, ...extra }] });
  const usage = { prompt_tokens: 5, completion_tokens: 2 };

  test("chat: a stream with neither finish_reason nor [DONE] is an error", async () => {
    await assert.rejects(sample(chat, [part({ content: "half" })]), truncated("compat"));
    await assert.rejects(sample(chat, []), truncated("compat"));
  });

  test("chat: finish_reason without [DONE], or [DONE] without finish_reason, is a whole answer", async () => {
    const noDone = await sample(chat, [part({ content: "whole" }), part({}, { finish_reason: "stop" }), { choices: [], usage }]);
    assert.equal(textOf(noDone), "whole");
    assert.equal(noDone.stop_reason, "end_turn");
    assert.equal(noDone.usage.input_tokens, 5);
    const noFinish = await sample(chat, [part({ content: "whole" }), "[DONE]"]);
    assert.equal(textOf(noFinish), "whole");
    assert.equal(noFinish.stop_reason, "end_turn");
    const length = await sample(chat, [part({ content: "cut" }), part({}, { finish_reason: "length" })]);
    assert.equal(length.stop_reason, "max_tokens");
  });

  const responses = (url) => new ResponsesProvider({ name: "openai", baseURL: url, apiKey: "k", maxRetries: 0 });
  const delta = { type: "response.output_text.delta", output_index: 0, delta: "half" };
  const response = { id: "resp_1", model: "gpt-x", usage: { input_tokens: 5, output_tokens: 2 } };

  test("responses: a stream without response.completed or response.incomplete is an error, [DONE] or not", async () => {
    await assert.rejects(sample(responses, [delta]), truncated("openai"));
    await assert.rejects(sample(responses, [delta, "[DONE]"]), truncated("openai"));
    await assert.rejects(sample(responses, []), truncated("openai"));
  });

  test("responses: response.completed and response.incomplete end the response", async () => {
    const done = await sample(responses, [delta, { type: "response.completed", response }]);
    assert.equal(textOf(done), "half");
    assert.equal(done.stop_reason, "end_turn");
    const incomplete = { ...response, incomplete_details: { reason: "max_output_tokens" } };
    const cut = await sample(responses, [delta, { type: "response.incomplete", response: incomplete }]);
    assert.equal(cut.stop_reason, "max_tokens");
  });

  test("anthropic: a stream without message_stop is an error the loop retries", async () => {
    const message = { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null };
    const events = [
      { type: "message_start", message: { ...message, usage: { input_tokens: 5, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "half" } },
    ];
    const anthropic = (url) => new AnthropicProvider({ client: new Anthropic({ apiKey: "k", baseURL: url.replace(/\/v1$/, ""), maxRetries: 0 }) });
    await assert.rejects(sample(anthropic, events), (err) => err instanceof Anthropic.AnthropicError && err.retryable === true);
    const whole = await sample(anthropic, [
      ...events,
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ]);
    assert.equal(textOf(whole), "half");
  });
});
