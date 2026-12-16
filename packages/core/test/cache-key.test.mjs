// The prompt cache key: one per conversation, kept by forks, sent as prompt_cache_key to OpenAI's own API only.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ChatProvider, ResponsesProvider } from "@pure-agent/ai";
import { Agent } from "@pure-agent/core";

const usage = { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
const reply = (content, stop_reason = "end_turn") => ({ id: "m", type: "message", role: "assistant", model: "fake", content, stop_reason, usage });

/** A provider that records each request's cache key and answers with a tool call first, then text. */
function fake() {
  const keys = [];
  return {
    keys,
    provider: {
      name: "fake",
      async sample(req) {
        keys.push(req.cacheKey);
        const called = req.messages.some((m) => Array.isArray(m.content) && m.content.some((b) => b.type === "tool_result"));
        return called ? reply([{ type: "text", text: "done" }]) : reply([{ type: "tool_use", id: "c1", name: "noop", input: {} }], "tool_use");
      },
    },
  };
}
const noop = { name: "noop", description: "Does nothing.", permission: "read", inputSchema: { type: "object" }, run: async () => "ok" };

describe("cache key", () => {
  test("every turn of a conversation carries the same key; forks and continueWith keep it; agents differ", async () => {
    const f = fake();
    const agent = new Agent({ provider: f.provider, tools: [noop] });
    await agent.run("one");
    await agent.run("two");
    const key = f.keys[0];
    assert.match(key, /^[0-9a-f-]{36}$/);
    assert.deepEqual(f.keys, [key, key, key]);
    await agent.fork().run("forked");
    await agent.continueWith({ effort: "low" }).run("continued");
    assert.ok(f.keys.every((k) => k === key));
    await new Agent({ provider: f.provider, tools: [noop] }).run("other");
    assert.notEqual(f.keys.at(-1), key);
  });

  test("an explicit key is used as given", async () => {
    const f = fake();
    await new Agent({ provider: f.provider, tools: [noop], cacheKey: "session-1" }).run("x");
    assert.deepEqual(f.keys, ["session-1", "session-1"]);
  });

  const req = (cacheKey) => ({
    model: "gpt-x",
    system: "s",
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    maxTokens: 10,
    effort: "high",
    showThinking: false,
    fallbacks: false,
    cacheKey,
  });

  test("sent as prompt_cache_key to api.openai.com only, at most 64 characters", () => {
    const openai = new ResponsesProvider({ apiKey: "k" });
    assert.equal(openai.body(req("abc")).prompt_cache_key, "abc");
    assert.equal(openai.body(req("k".repeat(100))).prompt_cache_key, "k".repeat(64));
    assert.equal("prompt_cache_key" in openai.body(req(undefined)), false);
    const chat = new ChatProvider({ name: "openai", baseURL: "https://api.openai.com/v1", apiKey: "k" });
    assert.equal(chat.body(req("abc")).prompt_cache_key, "abc");
    for (const other of [
      new ResponsesProvider({ name: "local", baseURL: "http://127.0.0.1:8000/v1" }),
      new ChatProvider({ name: "gateway", baseURL: "https://gateway.example/v1", apiKey: "k" }),
    ]) {
      assert.equal("prompt_cache_key" in other.body(req("abc")), false, other.name);
    }
  });
});
