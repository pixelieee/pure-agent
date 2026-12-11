// The Anthropic adapter's error classification and the message types it sends as they are. No network.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { anthropicFailure, AnthropicProvider } from "@pure-agent/ai";

describe("anthropic adapter", () => {
  test("anthropicFailure names the SDK's errors and nothing else", () => {
    const api = (Cls, status) => new Cls(status, { type: "error" }, "boom", new Headers());
    assert.equal(anthropicFailure(api(Anthropic.AuthenticationError, 401)), "authentication");
    assert.equal(anthropicFailure(new Anthropic.APIConnectionError({ message: "down" })), "connection");
    assert.equal(anthropicFailure(api(Anthropic.RateLimitError, 429)), "rate_limit");
    assert.equal(anthropicFailure(api(Anthropic.BadRequestError, 400)), "bad_request");
    assert.equal(anthropicFailure(api(Anthropic.InternalServerError, 500)), "api");
    assert.equal(anthropicFailure(new Anthropic.AnthropicError("Could not resolve authentication method")), "no_credentials");
    assert.equal(anthropicFailure(new Anthropic.AnthropicError("something else")), undefined);
    assert.equal(anthropicFailure(new Error("plain")), undefined);
  });

  test("messages are sent in the shape they are logged in", () => {
    const p = new AnthropicProvider({ client: {} });
    const messages = [
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: [
          { type: "thinking", thinking: "t", signature: "sig" },
          { type: "tool_use", id: "a", name: "read", input: { path: "x" } },
        ],
      },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "a", content: "ok" }] },
    ];
    const body = p.body({ model: "m", system: "s", messages, tools: [], maxTokens: 10, effort: "high", showThinking: true, fallbacks: false });
    assert.deepEqual(body.messages, messages);
  });
});
