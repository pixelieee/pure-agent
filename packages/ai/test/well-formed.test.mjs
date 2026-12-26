// No request holds half a surrogate pair: hosts refuse it, and it would come back with every later request.
import assert from "node:assert/strict";
import { test } from "node:test";
import { AnthropicProvider, ChatProvider, ResponsesProvider } from "@pure-agent/ai";
import { stubServer } from "../../../test/helpers.mjs";
import { wellFormed } from "../dist/well-formed.js";

const HALF = "\u{1F600}".slice(0, 1);
const OTHER_HALF = "\u{1F600}".slice(1);

test("halves of a pair are replaced in strings and keys, whole pairs stay", () => {
  assert.equal(wellFormed(`${OTHER_HALF}a\u{1F600}${HALF}`), "\uFFFDa\u{1F600}\uFFFD");
  assert.deepEqual(wellFormed({ [`k${HALF}`]: [1, null, true, { s: HALF }] }), { "k\uFFFD": [1, null, true, { s: "\uFFFD" }] });
});

test("a value that needs no change is returned as it is", () => {
  const value = { a: ["\u{1F600}", { b: undefined }], c: 1 };
  assert.equal(wellFormed(value), value);
});

const request = {
  model: "m",
  system: `system ${HALF}`,
  messages: [
    { role: "user", content: `prompt ${HALF}` },
    { role: "assistant", content: [{ type: "tool_use", id: "c1", name: "write", input: { text: HALF } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content: `result ${HALF}` }] },
  ],
  tools: [{ name: "write", description: `cut ${HALF}`, inputSchema: { type: "object" } }],
  maxTokens: 100,
  effort: "high",
  showThinking: false,
};
const ctx = { signal: new AbortController().signal, emit() {} };
/** The strings in a JSON value; those that are JSON themselves (tool arguments) are read as such. */
function strings(value) {
  if (typeof value === "string") return value.startsWith("{") ? strings(JSON.parse(value)) : [value];
  return value && typeof value === "object" ? Object.values(value).flatMap(strings) : [];
}
const assertClean = (body) => {
  const all = strings(body);
  assert.equal(all.filter((s) => s.includes("\uFFFD")).length, 5, all.join(" | "));
  assert.deepEqual(
    all.filter((s) => /\p{Surrogate}/u.test(s)),
    [],
  );
};

for (const [name, make] of [
  ["chat", (url) => new ChatProvider({ baseURL: url, apiKey: "k", maxRetries: 0 })],
  ["responses", (url) => new ResponsesProvider({ baseURL: url, apiKey: "k", maxRetries: 0 })],
])
  test(`${name}: a conversation with half a character is sent without it`, async (t) => {
    const stub = await stubServer(() => ({ status: 400, body: { error: { message: "stop here" } } }));
    t.after(() => stub.close());
    await assert.rejects(make(stub.url).sample(request, ctx), /stop here/);
    assertClean(stub.requests[0].body);
  });

test("anthropic: a conversation with half a character is sent without it", async () => {
  let sent;
  const client = {
    beta: {
      messages: {
        stream(body) {
          sent = body;
          throw new Error("stop here");
        },
      },
    },
  };
  await assert.rejects(new AnthropicProvider({ client }).sample(request, ctx), /stop here/);
  assertClean(sent);
});
