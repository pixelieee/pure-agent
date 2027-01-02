// The address of an endpoint that quotes it in its errors shows in none of the places where an agent reports them. No network.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ChatProvider, createProvider, ResponsesProvider } from "@pure-agent/ai";
import { Agent } from "@pure-agent/core";
import { stubServer } from "../../../test/helpers.mjs";

const PATH = "/team-7f3a/model-1-eu/v1";
const own = { apiKey: "test-key", retryBaseMs: 1 };
const makers = {
  chat: (baseURL) => new ChatProvider({ name: "x", baseURL, ...own }),
  responses: (baseURL) => new ResponsesProvider({ name: "x", baseURL, ...own }),
  anthropic: (baseURL) => createProvider("x", {}, { x: { api: "anthropic", baseURL } }),
};

describe("an endpoint that quotes its address", () => {
  for (const [name, make] of Object.entries(makers))
    test(`${name}: [address] in a task's error, an aside's and a retry event`, async () => {
      const stub = await stubServer((r, n) => {
        const at = `http://${r.headers.host}${PATH}`;
        const error = {
          type: n === 1 ? "overloaded_error" : "invalid_request_error",
          message: `model-1-eu, api v1: no such route at ${at}/x on ${r.headers.host}`,
        };
        // The first one passes: the turn is sent again.
        if (n > 1) return { status: 400, body: { type: "error", error } };
        return name === "anthropic" ? { sse: [{ type: "error", error }] } : { status: 503, headers: { "retry-after": "0" }, body: { error } };
      });
      try {
        const agent = new Agent({ model: "model-1-eu", provider: make(stub.url.replace("/v1", PATH)), tools: [], system: "s" });
        const events = [];
        const errors = [];
        await agent.run("go", { onEvent: (e) => events.push(e.event) }).catch((err) => errors.push(err));
        await agent.aside([{ type: "text", text: "why?" }]).catch((err) => errors.push(err));
        const retries = events.filter((e) => e.type === "retry").map((e) => e.reason);
        assert.deepEqual([retries.length, errors.length], [1, 2]);
        for (const text of [...retries, ...errors.map((err) => err.message)])
          assert.match(text, /model-1-eu, api v1: no such route at \[address\]\/x on \[address\]/);
        const all = JSON.stringify([events, agent.log, errors.map((err) => [err.message, err.stack, err])]);
        assert.ok(!all.includes(new URL(stub.url).host) && !all.includes("team-7f3a"), all);
      } finally {
        await stub.close();
      }
    });
});
