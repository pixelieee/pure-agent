// createProvider(): what each provider is sent of the environment. A local stub, no network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AnthropicProvider, createProvider } from "@pure-agent/ai";
import { stubServer } from "../../../test/helpers.mjs";

/** Run `fn` with these variables of the process, and put back what was there. */
async function withEnv(vars, fn) {
  const was = Object.keys(vars).map((name) => [name, process.env[name]]);
  Object.assign(process.env, vars);
  try {
    return await fn();
  } finally {
    for (const [name, value] of was)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}

test("a provider of the user's own with the Messages API gets its own key only, and Anthropic keeps its headers", async () => {
  const stub = await stubServer(() => ({ status: 400, body: { error: { message: "enough" } } }));
  const vars = {
    ANTHROPIC_CUSTOM_HEADERS: "X-Gateway: gate\nAuthorization: Bearer header-token\nX-Api-Key: header-key",
    ANTHROPIC_AUTH_TOKEN: "token",
    ANTHROPIC_API_KEY: "anthropic-key",
    ANTHROPIC_BASE_URL: stub.url,
  };
  const request = { model: "m", maxTokens: 16, system: "", messages: [{ role: "user", content: "hi" }], tools: [] };
  const ctx = { signal: new AbortController().signal, emit() {} };
  try {
    await withEnv(vars, async () => {
      const providers = { keyed: { api: "anthropic", baseURL: stub.url, keyEnv: "KEYED" }, open: { api: "anthropic", baseURL: stub.url } };
      for (const [name, key] of [
        ["keyed", "own-key"],
        ["open", "none"],
      ]) {
        const provider = createProvider(name, { KEYED: "own-key" }, providers);
        await assert.rejects(provider.sample(request, ctx));
        await assert.rejects(provider.listModels(ctx.signal));
        const sent = stub.requests.splice(0);
        assert.equal(sent.length, 2);
        for (const { headers } of sent) {
          assert.deepEqual([headers.authorization, headers["x-api-key"], headers["x-gateway"]], [`Bearer ${key}`, undefined, undefined], name);
          assert.doesNotMatch(JSON.stringify(headers), /header-|anthropic-key|"token"/, name);
        }
      }
      assert.equal(process.env.ANTHROPIC_CUSTOM_HEADERS, vars.ANTHROPIC_CUSTOM_HEADERS);
      await assert.rejects(new AnthropicProvider().sample(request, ctx));
      assert.equal(stub.requests[0].headers["x-gateway"], "gate");
    });
  } finally {
    await stub.close();
  }
});
