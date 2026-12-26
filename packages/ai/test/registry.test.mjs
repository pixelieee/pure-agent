// From a name and variables to a provider (registry.ts), against a local stub.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AnthropicProvider, createProvider } from "@pure-agent/ai";
import { stubServer } from "../../../test/helpers.mjs";

const headers = "X-Gateway: gateway-1\nAuthorization: Bearer token-1\nX-Api-Key: key-1\nanthropic-version: 2000-01-01";
const ctx = { signal: new AbortController().signal, emit() {} };
const request = {
  model: "m",
  system: "",
  messages: [{ role: "user", content: "hi" }],
  tools: [],
  maxTokens: 10,
  effort: "high",
  showThinking: false,
};

/** The headers of the model list's and a turn's request; what the stub answers does not matter. */
async function asked(provider, { requests }) {
  await provider.listModels(ctx.signal);
  await assert.rejects(provider.sample(request, ctx));
  assert.equal(requests.length, 2);
  return requests.map((r) => r.headers);
}
const reply = (r) => (r.method === "GET" ? { body: { data: [], has_more: false } } : { status: 400, body: { error: { message: "no" } } });

test("a provider of the user's own is sent its own headers only, and the built-in one those of its variable", async (t) => {
  const before = process.env.ANTHROPIC_CUSTOM_HEADERS;
  t.after(() => (before === undefined ? delete process.env.ANTHROPIC_CUSTOM_HEADERS : (process.env.ANTHROPIC_CUSTOM_HEADERS = before)));
  process.env.ANTHROPIC_CUSTOM_HEADERS = headers;
  for (const keyEnv of ["MINE_KEY", undefined]) {
    const stub = await stubServer(reply);
    try {
      const mine = createProvider("mine", { ...process.env, MINE_KEY: "own-key" }, { mine: { api: "anthropic", baseURL: stub.url, keyEnv } });
      for (const h of await asked(mine, stub)) {
        assert.deepEqual([h.authorization, h["x-api-key"], h["x-gateway"]], [`Bearer ${keyEnv ? "own-key" : "none"}`, undefined, undefined]);
        assert.notEqual(h["anthropic-version"], "2000-01-01");
        assert.ok(h["anthropic-version"]);
      }
      assert.equal(process.env.ANTHROPIC_CUSTOM_HEADERS, headers);
    } finally {
      await stub.close();
    }
  }
  const stub = await stubServer(reply);
  const url = process.env.ANTHROPIC_BASE_URL;
  t.after(() => (url === undefined ? delete process.env.ANTHROPIC_BASE_URL : (process.env.ANTHROPIC_BASE_URL = url)));
  process.env.ANTHROPIC_BASE_URL = stub.url;
  try {
    for (const h of await asked(new AnthropicProvider(), stub)) assert.deepEqual([h["x-gateway"], h.authorization], ["gateway-1", "Bearer token-1"]);
  } finally {
    await stub.close();
  }
});
