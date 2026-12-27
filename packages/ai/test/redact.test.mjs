// The API key never shows in an error, whatever the endpoint puts in its error text. No network.
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { describe, test } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { AnthropicProvider, ChatProvider, ContextOverflowError, createProvider, ProviderError, ResponsesProvider } from "@pure-agent/ai";
import { stubServer } from "../../../test/helpers.mjs";
import { HEADER_MARK, inTurn, keyRemover, redactValue } from "../dist/providers/redact.js";

const redactKey = (text, key) => keyRemover(key)(text);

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
    const cut = await failure(chat, { status: 400, body: `${"-".repeat(495)}${KEY}, and more` });
    assert.equal(cut.err.message, `compat: 400 ${"-".repeat(495)}${MARK}`, "not half a key, or half a mark, where long text is cut");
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

  test("anthropic: the headers of the environment", async (t) => {
    const before = process.env.ANTHROPIC_CUSTOM_HEADERS;
    t.after(() => (before === undefined ? delete process.env.ANTHROPIC_CUSTOM_HEADERS : (process.env.ANTHROPIC_CUSTOM_HEADERS = before)));
    process.env.ANTHROPIC_CUSTOM_HEADERS = `X-Trace: on\nAuthorization: Bearer ${KEY}\nX-Gate: gate-pass-71`;
    const error = { type: "error", error: { type: "authentication_error", message: `trace on; got Bearer ${KEY} and gate-pass-71` } };
    const make = (url) =>
      new AnthropicProvider({ client: new Anthropic({ apiKey: "other-key-0", baseURL: url.replace(/\/v1$/, ""), maxRetries: 0 }) });
    const { err } = await failure(make, { status: 401, body: error });
    assert.equal(err.error.error.message, "trace on; got Bearer [header value] and [header value]");
  });

  test("anthropic: what the SDK prints about stream data that it can't parse", async (t) => {
    const printed = [];
    t.mock.method(console, "error", (...args) => printed.push(args));
    const env = { ANTHROPIC_API_KEY: KEY, ANTHROPIC_AUTH_TOKEN: undefined, ANTHROPIC_BASE_URL: undefined, ANTHROPIC_LOG: undefined };
    const before = Object.fromEntries(Object.keys(env).map((name) => [name, process.env[name]]));
    const set = (vars) => {
      for (const [name, value] of Object.entries(vars)) value === undefined ? delete process.env[name] : (process.env[name] = value);
    };
    t.after(() => set(before));
    const step = { headers: { "content-type": "text/event-stream" }, body: `event: message_start\ndata: ${quoted}\n\n` };
    const root = (url) => url.replace(/\/v1$/, "");
    const relay = (url) => ({ relay: { api: "anthropic", baseURL: root(url), keyEnv: "RELAY" } });
    for (const make of [
      (url) => (set({ ...env, ANTHROPIC_BASE_URL: root(url) }), new AnthropicProvider()),
      (url) => createProvider("relay", { RELAY: KEY }, relay(url)),
    ]) {
      await failure(make, step);
      assert.deepEqual(printed.splice(0), [
        ["Could not parse message into JSON:", hidden],
        ["From chunk:", ["event: message_start", `data: ${hidden}`]],
      ]);
    }
    const logger = { error() {}, warn() {}, info() {}, debug() {} };
    assert.equal(new AnthropicProvider({ client: new Anthropic({ apiKey: KEY, logger }) }).client.logger, logger, "a caller's own logger stays");
  });

  test("chat and responses: a model list that is not JSON", async () => {
    for (const Provider of [ChatProvider, ResponsesProvider]) {
      const { err } = await failure((url) => new Provider({ name: "p", baseURL: url, apiKey: KEY, maxRetries: 0 }), { body: KEY }, list);
      assert.equal(err.message, `p: unexpected model list: ${MARK}`);
    }
  });
});

describe("an endpoint's error of an unexpected shape keeps its words", () => {
  const chat = (url) => new ChatProvider({ name: "p", baseURL: url, apiKey: KEY, maxRetries: 0 });
  const responses = (url) => new ResponsesProvider({ name: "p", baseURL: url, apiKey: KEY, maxRetries: 0 });

  test("a code or a message in a stream error that is not a string", async () => {
    for (const [make, event, message, code] of [
      [responses, { type: "error", message: "overloaded", code: 429 }, "overloaded", "429"],
      [responses, { type: "error", message: { detail: quoted } }, JSON.stringify({ detail: hidden })],
      [chat, { error: { message: "overloaded", code: 429 } }, "overloaded", "429"],
      [chat, { error: { message: { detail: "overloaded" }, code: { a: 1 } } }, '{"detail":"overloaded"}', '{"a":1}'],
      [chat, { error: { message: 5 } }, "5"],
    ]) {
      const { err } = await failure(make, { sse: [event] });
      assert.ok(err instanceof ProviderError);
      assert.deepEqual([err.message, err.code], [`p: ${message}`, code]);
    }
    const long = await failure(responses, { sse: [{ type: "error", message: "prompt is too long", code: 400 }] });
    assert.ok(long.err instanceof ContextOverflowError);
  });

  test("an error in a stream is retryable when it would be before the stream", async () => {
    const busy = [{ code: "server_error" }, { type: "overloaded_error" }, { code: "rate_limit_exceeded" }, { code: 502 }, { code: "503" }];
    const lasting = [{ code: "insufficient_quota", type: "rate_limit_error" }, { code: "invalid_prompt" }, { code: 400 }, { code: null }, {}];
    for (const [errors, retryable] of [
      [busy, true],
      [lasting, undefined],
    ])
      for (const error of errors.map((e) => ({ message: "no", ...e })))
        for (const [make, event] of [
          [chat, { error }],
          [responses, { type: "response.failed", response: { error } }],
          [responses, { type: "error", error }],
        ]) {
          const { err } = await failure(make, { sse: [event] });
          assert.ok(err instanceof ProviderError);
          assert.equal(err.retryable, retryable, JSON.stringify(event));
        }
  });

  test("responses: `error` counts when it says something", async () => {
    for (const [event, message, code] of [
      [{ message: "top", code: "c", error: { type: "server_error" } }, "top", "c"],
      [{ code: "c", error: "a text" }, "a text", "c"],
      [{ error: {} }, "the response failed", undefined],
    ]) {
      const { err } = await failure(responses, { sse: [{ type: "error", ...event }] });
      assert.deepEqual([err.message, err.code], [`p: ${message}`, code]);
    }
  });

  test("an overflow is told by the original words, also when one of them is the key", async () => {
    const short = (url) => new ChatProvider({ name: "p", baseURL: url, apiKey: "token", maxRetries: 0 });
    for (const body of ["exceeded model token limit: 262144", { error: { message: "exceeded model token limit: 262144" } }]) {
      const { err } = await failure(short, { status: 400, body });
      assert.ok(err instanceof ContextOverflowError);
      assert.equal(err.message, `p: 400 exceeded model ${MARK} limit: 262144`);
    }
  });
});

describe("redactValue()", () => {
  test("an error's causes, body, headers and stack, each still what it was", () => {
    const cause = new Error(`cause ${KEY}`);
    const err = Object.assign(new Error(`top ${KEY}`, { cause }), {
      error: { list: [quoted, 7, null], [KEY]: true },
      headers: new Headers({ "x-echo": KEY, "x-id": "1" }),
      status: 401,
    });
    assert.equal(redactValue(err, inTurn([keyRemover(undefined), keyRemover(KEY)])), err);
    assert.equal(err.cause, cause);
    assert.ok(!inspect(err, { depth: 10, showHidden: true }).includes(KEY));
    assert.deepEqual(err.error, { list: [hidden, 7, null], [MARK]: true });
    assert.deepEqual(
      [...err.headers],
      [
        ["x-echo", MARK],
        ["x-id", "1"],
      ],
    );
    assert.equal(err.status, 401);
    err.stack = "writable";
    assert.equal(err.stack, "writable");
  });

  test("a key with a quote in it, or of digits, inside a body", () => {
    assert.deepEqual(redactValue({ message: 'bad ab"cdefgh' }, keyRemover('ab"cdefgh')), { message: `bad ${MARK}` });
    assert.deepEqual(redactValue({ key: 123456789012 }, keyRemover("123456789012")), { key: MARK });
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

  test("in JSON text: after an escape, and with a quote in the key", () => {
    assert.equal(redacted(String.raw`{"detail":"Bad key:\nsk-test-Zq8***5bN"}`), String.raw`{"detail":"Bad key:\n${MARK}"}`);
    assert.equal(redacted(String.raw`{"detail":"ab\"cdefgh"}`, 'ab"cdefgh'), `{"detail":"${MARK}"}`);
  });

  test("a mark stays whole when the text is redacted again, and spaces around the key do not count", () => {
    assert.equal(redacted(redacted("Invalid key", "key"), "key"), `Invalid ${MARK}`);
    assert.equal(redacted("Invalid abcd", " abcd\n"), `Invalid ${MARK}`);
  });

  test("a long text is cut, and leaves no piece of the key at its end", () => {
    const pad = "- ".repeat(32 * 1024 - 4);
    const out = redacted(`${pad}${KEY} ${"-".repeat(1000)}`);
    assert.ok(out.length < 64 * 1024 && !out.includes(KEY.slice(0, 4)));
  });

  test("a short key only where it stands alone", () => {
    assert.equal(redacted("bad key abc: abcde, xabc (abc)", "abc"), `bad key ${MARK}: abcde, xabc (${MARK})`);
    assert.equal(redacted("密钥abc错误, éabc", "abc"), `密钥${MARK}错误, éabc`);
    assert.equal(redacted("密钥sk-t***55bN错误"), `密钥${MARK}错误`);
  });
});

test("a short key or header value that is alone in base64", () => {
  for (const mark of [MARK, HEADER_MARK])
    for (const secret of ["token", "s3cret-9"])
      for (const form of ["base64", "base64url"]) {
        const text = Buffer.from(secret).toString(form);
        assert.equal(keyRemover(secret, mark)(`refused ${text}, not x${text.slice(0, 5)}`), `refused ${mark}, not x${text.slice(0, 5)}`);
      }
});

test("the key in base64, wherever it stands in what was encoded", () => {
  const key = "sk-proj-0123456789?~abcdef";
  for (const user of ["", "a:", "me:", "you:"])
    for (const after of ["", "\n", ":x"])
      for (const form of ["base64", "base64url"]) {
        const said = redactKey(`refused: Basic ${Buffer.from(user + key + after).toString(form)}.`, key);
        assert.match(said, /^refused: Basic \S{0,6}\[API key\]\S{0,6}\.$/, `${user}|${after}|${form}: ${said}`);
      }
  assert.equal(
    redactKey("an ordinary sentence, with aW4gYmFzZTY0IG9mIGl0cyBvd24= in it", key),
    "an ordinary sentence, with aW4gYmFzZTY0IG9mIGl0cyBvd24= in it",
  );
});
