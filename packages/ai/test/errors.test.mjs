// A request too large for the context window is a ContextOverflowError, from every provider. No network.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import {
  AnthropicProvider,
  ChatProvider,
  ContextOverflowError,
  estimateMessages,
  estimateTokens,
  isContextOverflow,
  overflowOf,
  ProviderError,
  ResponsesProvider,
} from "@pure-agent/ai";
import { stubServer } from "../../../test/helpers.mjs";

const req = { model: "m", system: "s", messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 100, effort: "high", showThinking: false };
const ctx = () => ({ signal: new AbortController().signal, emit() {} });

async function sample(make, step) {
  const stub = await stubServer(() => step);
  try {
    return await make(stub.url).sample(req, ctx());
  } finally {
    await stub.close();
  }
}

describe("overflowOf()", () => {
  test("each API's wording; sizes when given; rate limits never count", () => {
    const anthropic = overflowOf("anthropic", 400, "prompt is too long: 213,662 tokens > 200000 maximum");
    assert.ok(anthropic instanceof ContextOverflowError && anthropic instanceof ProviderError);
    assert.deepEqual([anthropic.tokens, anthropic.limit, anthropic.status], [213662, 200000, 400]);
    const openai = overflowOf(
      "openai",
      400,
      "This model's maximum context length is 128000 tokens. However, your messages resulted in 130512 tokens.",
      "context_length_exceeded",
    );
    assert.deepEqual([openai.tokens, openai.limit, openai.code], [130512, 128000, "context_length_exceeded"]);
    for (const m of [
      "Your input exceeds the context window of this model",
      "context window exceeds limit (2013)",
      "Invalid request: exceeded model token limit: 262144",
      "Total tokens of image and text exceed max message tokens; input length exceeds",
      "token limit exceeded",
    ])
      assert.ok(overflowOf("compat", 400, m), m);
    assert.ok(overflowOf("compat", 400, "bad", "context_length_exceeded"), "by code alone");
    assert.equal(overflowOf("compat", 429, "too many tokens"), undefined);
    assert.equal(overflowOf("compat", 400, "Rate limit reached: too many tokens per minute (TPM)"), undefined);
    assert.equal(overflowOf("compat", 400, "invalid tool schema"), undefined);
    assert.equal(overflowOf("compat", 413, "payload too large"), undefined, "413 alone counts only for Anthropic");
    assert.ok(overflowOf("anthropic", 413, "Request Entity Too Large", undefined, { strict413: true }));
    assert.ok(isContextOverflow(openai));
    assert.equal(isContextOverflow(new ProviderError("x", "y")), false);
  });
});

describe("providers throw ContextOverflowError", () => {
  test("chat and responses: an HTTP 400 with the API's code; chat: an error in the stream", async () => {
    const chat = (url) => new ChatProvider({ name: "compat", baseURL: url, apiKey: "k", reasoningEffort: false, maxRetries: 0 });
    const body = {
      error: {
        message: "This model's maximum context length is 32768 tokens. However, you requested 40000 tokens.",
        code: "context_length_exceeded",
      },
    };
    await assert.rejects(
      sample(chat, { status: 400, body }),
      (err) => err instanceof ContextOverflowError && err.limit === 32768 && err.tokens === 40000 && err.status === 400,
    );
    await assert.rejects(sample(chat, { sse: [{ error: { message: "context window exceeds limit", code: 2013 } }] }), ContextOverflowError);
    await assert.rejects(sample(chat, { status: 400, body: { error: { message: "bad tool" } } }), (err) => !(err instanceof ContextOverflowError));
    const responses = (url) => new ResponsesProvider({ name: "openai", baseURL: url, apiKey: "k", maxRetries: 0 });
    await assert.rejects(
      sample(responses, {
        sse: [
          {
            type: "response.failed",
            response: { error: { code: "context_length_exceeded", message: "Your input exceeds the context window of this model." } },
          },
        ],
      }),
      ContextOverflowError,
    );
  });

  test("anthropic: prompt is too long", async () => {
    const anthropic = (url) => new AnthropicProvider({ client: new Anthropic({ apiKey: "k", baseURL: url.replace(/\/v1$/, ""), maxRetries: 0 }) });
    const body = { type: "error", error: { type: "invalid_request_error", message: "prompt is too long: 205000 tokens > 200000 maximum" } };
    await assert.rejects(
      sample(anthropic, { status: 400, body }),
      (err) => err instanceof ContextOverflowError && err.tokens === 205000 && err.limit === 200000 && err.cause instanceof Anthropic.APIError,
    );
    await assert.rejects(
      sample(anthropic, { status: 400, body: { type: "error", error: { type: "invalid_request_error", message: "bad" } } }),
      (err) => err instanceof Anthropic.APIError,
    );
  });
});

describe("estimateTokens()", () => {
  test("CJK one each, other text by UTF-8 bytes / 4, images 1,600; messages add a little each", () => {
    assert.equal(estimateTokens(""), 0);
    assert.equal(estimateTokens("abcd".repeat(10)), 10);
    assert.equal(estimateTokens("你好世界"), 4);
    assert.equal(estimateTokens("こんにちは안녕"), 7);
    assert.equal(estimateTokens("改 core 了"), 2 + 2);
    assert.equal(estimateTokens([{ type: "image", source: { type: "base64", media_type: "image/png", data: "x".repeat(99999) } }]), 1600);
    const call = { type: "tool_use", id: "1", name: "read", input: { path: "a.ts" } };
    assert.equal(estimateTokens([call]), estimateTokens("read") + estimateTokens('{"path":"a.ts"}'));
    assert.equal(estimateTokens([{ type: "tool_result", tool_use_id: "1", content: [{ type: "text", text: "abcd" }] }]), 1);
    assert.equal(
      estimateMessages([
        { role: "user", content: "abcd" },
        { role: "assistant", content: [{ type: "text", text: "abcdabcd" }] },
      ]),
      4 + 1 + 4 + 2,
    );
  });
});
