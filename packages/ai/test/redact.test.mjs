// The API key never shows in an error, whatever the endpoint puts in its error text. No network.
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { describe, test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { AnthropicProvider, ChatProvider, ContextOverflowError, ResponsesProvider } from "@pure-agent/ai";
import { stubServer } from "../../../test/helpers.mjs";
import { redactKey } from "../dist/providers/redact.js";

const KEY = "sk-test-Zq81mVx02LrT55bN";
const MARK = "[API key]";
const req = { model: "m", system: "s", messages: [{ role: "user", content: "hi" }], tools: [], maxTokens: 100, effort: "high", showThinking: false };

/** What `call` throws and the events it emits, when the endpoint gives `step` for each request. */
async function failure(make, step, call = (p, ctx) => p.sample(req, ctx)) {
  const stub = await stubServer(() => step);
  const events = [];
  try {
    await call(make(stub.url), { signal: new AbortController().signal, emit: (e) => events.push(e) });
  } catch (err) {
    // Everything on the error, also what is not in its message: the body, the causes, the stack.
    const all = inspect({ err, events }, { depth: 10, showHidden: true });
    assert.ok(!all.includes(KEY) && !all.includes(KEY.slice(0, 12)), all);
    return { err, events };
  } finally {
    await stub.close();
  }
  assert.fail("nothing was thrown");
}

const list = (p) => p.listModels();
const quoted = `Incorrect API key provided: ${KEY}. Again: ${KEY}`;
const hidden = `Incorrect API key provided: ${MARK}. Again: ${MARK}`;

describe("no provider's errors show the key", () => {
  test("chat", async () => {
    const chat = (url) => new ChatProvider({ name: "compat", baseURL: url, apiKey: KEY, maxRetries: 0 });
    const http = await failure(chat, { status: 401, body: { error: { message: quoted } } });
    assert.equal(http.err.message, `compat: 401 ${hidden}`);
    assert.equal(
      (await failure(chat, { status: 401, body: quoted }, list)).err.message,
      `compat: 401 ${hidden}`,
      "a body that is text; the model list",
    );
    const cut = await failure(chat, { status: 400, body: `${"-".repeat(490)}${KEY}` });
    assert.equal(cut.err.message, `compat: 400 ${"-".repeat(490)}${MARK}`, "not half a key where long text is cut");
    assert.equal((await failure(chat, { sse: [{ error: { message: quoted, code: KEY } }] })).err.message, `compat: ${hidden}`);
    assert.equal((await failure(chat, { sse: [`no JSON ${KEY}`] })).err.message, `compat: unexpected stream data: no JSON ${MARK}`);
    const overflow = await failure(chat, { status: 400, body: { error: { message: `prompt is too long, ${KEY}` } } });
    assert.ok(overflow.err instanceof ContextOverflowError);
    const retried = (url) => new ChatProvider({ name: "compat", baseURL: url, apiKey: KEY, maxRetries: 1, retryBaseMs: 1 });
    const { events } = await failure(retried, { status: 500, body: { error: quoted } });
    assert.deepEqual(events, [{ type: "retry", reason: `retrying (2/2) after 500 ${hidden}` }]);
  });

  test("responses, also when an error event holds its message in `error`", async () => {
    const responses = (url) => new ResponsesProvider({ baseURL: url, apiKey: KEY, maxRetries: 0 });
    assert.equal((await failure(responses, { status: 401, body: { error: { message: quoted } } })).err.message, `openai: 401 ${hidden}`);
    for (const event of [
      { type: "response.failed", response: { error: { message: quoted, code: "bad" } } },
      { type: "error", message: quoted, code: "bad" },
      { type: "error", error: { message: quoted, code: "bad" } },
    ]) {
      const { err } = await failure(responses, { sse: [event] });
      assert.deepEqual([err.message, err.code], [`openai: ${hidden}`, "bad"]);
    }
  });

  test("anthropic, with a key or a token: the error keeps its class and body", async () => {
    const error = { type: "error", error: { type: "authentication_error", message: quoted } };
    for (const auth of [{ apiKey: KEY }, { apiKey: null, authToken: KEY }]) {
      const anthropic = (url) => new AnthropicProvider({ client: new Anthropic({ ...auth, baseURL: url.replace(/\/v1$/, ""), maxRetries: 0 }) });
      for (const call of [undefined, list]) {
        const { err } = await failure(anthropic, { status: 401, body: error }, call);
        assert.ok(err instanceof Anthropic.AuthenticationError);
        assert.match(err.message, /Incorrect API key provided: \[API key\]\. Again: \[API key\]/);
        assert.equal(err.error.error.message, hidden);
      }
      const stream = await failure(anthropic, { sse: [error] });
      assert.match(stream.err.message, /Incorrect API key provided: \[API key\]/);
      const long = { type: "error", error: { type: "invalid_request_error", message: `prompt is too long, ${KEY}` } };
      assert.ok((await failure(anthropic, { status: 400, body: long })).err instanceof ContextOverflowError);
    }
  });
});

describe("redactKey()", () => {
  const redacted = (text, key = KEY) => redactKey(text, key);

  test("a shortened key: its first and last characters around a mask", () => {
    for (const shown of ["sk-test-****5bN", "sk-t...T55bN", "sk-…55bN", "********5bN", "sk-test-Zq81mVx02***", "sk-•••N", "sk-xxxxxxxx5bN"])
      assert.equal(redacted(`bad key ${shown}, sorry.`), `bad key ${MARK}, sorry.`, shown);
    assert.equal(redacted("(sk-t***5bN)."), `(${MARK}).`);
  });

  test("a key that was cut, or stands inside a longer word", () => {
    assert.equal(redacted(`bad key ${KEY.slice(0, 15)}`), `bad key ${MARK}`);
    assert.equal(redacted(`token=Bearer${KEY}x`), `token=Bearer${MARK}x`);
  });

  test("other text stays as it is", () => {
    for (const text of ["wait... *** no", "a **bold** word", "sk-other-123", "tasks...", "the key ends in 55bN", ""])
      assert.equal(redacted(text), text);
    assert.equal(redacted("model none, none"), "model none, none");
    assert.equal(redactKey("model none", "none"), "model none", "the stand-in for no key");
    assert.equal(redactKey("text", undefined), "text");
  });

  test("a short key only where it stands alone", () => {
    assert.equal(redacted("bad key abc: abcde, xabc (abc)", "abc"), `bad key ${MARK}: abcde, xabc (${MARK})`);
  });
});
