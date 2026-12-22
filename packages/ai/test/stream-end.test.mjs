// A stream that ends before the protocol says the response is over is an error, not a shorter answer. No network.
import assert from "node:assert/strict";
import http from "node:http";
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

  test("chat and responses: EOF mid-JSON event is incomplete and retryable, while complete EOF events and delimited bad JSON keep their semantics", async () => {
    const raw = async (make, payload) => {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(payload);
      });
      await new Promise((r) => server.listen(0, "127.0.0.1", r));
      try {
        return await make(`http://127.0.0.1:${server.address().port}/v1`).sample(req, ctx());
      } finally {
        server.closeAllConnections();
        server.close();
      }
    };
    await assert.rejects(raw(chat, 'data: {"choices":[{"delta":{"content":"par'), truncated("compat"));
    await assert.rejects(
      raw(responses, 'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"par'),
      truncated("openai"),
    );
    await assert.rejects(
      raw(chat, "data: not-json\n\n"),
      (err) => err instanceof ProviderError && /unexpected stream data/.test(err.message) && err.retryable === undefined,
    );
    const chatDone = await raw(
      chat,
      `data: ${JSON.stringify(part({ content: "ok" }, { finish_reason: "stop" }))}\n\ndata: ${JSON.stringify({ choices: [], usage })}`,
    );
    assert.equal(textOf(chatDone), "ok");
    assert.equal(chatDone.usage.input_tokens, 5);
    const respDone = await raw(
      responses,
      `event: response.output_text.delta\ndata: ${JSON.stringify(delta)}\n\nevent: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response })}`,
    );
    assert.equal(textOf(respDone), "half");
    await assert.rejects(
      raw(
        responses,
        `event: response.failed\ndata: ${JSON.stringify({ type: "response.failed", response: { error: { code: "server_error", message: "boom" } } })}`,
      ),
      (err) => err instanceof ProviderError && err.message === "openai: boom" && err.code === "server_error" && err.retryable === undefined,
    );
    await assert.rejects(
      raw(
        chat,
        `data: ${JSON.stringify(part({ tool_calls: [{ index: 0, id: "c1", function: { name: "read", arguments: "{}" } }] }, { finish_reason: "tool_calls" }))}\n\ndata: ${JSON.stringify({ error: { message: "mid-stream fail", code: "err" } })}`,
      ),
      (err) => err instanceof ProviderError && err.message === "compat: mid-stream fail" && err.retryable === undefined,
    );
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

  test("anthropic: broken sockets, empty 200 streams and transient mid-stream errors are retryable (#218)", async () => {
    const message = { id: "msg_1", type: "message", role: "assistant", model: "m", content: [], stop_reason: null };
    const start = [
      { type: "message_start", message: { ...message, usage: { input_tokens: 5, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "half" } },
    ];
    const run = async (handler, signal = new AbortController().signal) => {
      const stub = await stubServer(handler);
      try {
        const client = new Anthropic({ apiKey: "k", baseURL: stub.url.replace(/\/v1$/, ""), maxRetries: 0 });
        return await new AnthropicProvider({ client }).sample(req, { signal, emit() {} });
      } finally {
        await stub.close();
      }
    };
    const isConnRetry = (err) => err instanceof Anthropic.APIConnectionError && err.retryable === true;
    const isAnthropicRetry = (err) => err instanceof Anthropic.AnthropicError && err.retryable === true;
    // Mid-stream TCP cut -> APIConnectionError (extends APIError), still retryable.
    await assert.rejects(
      run(() => ({ sse: start, cut: true })),
      isConnRetry,
    );
    // Socket cut right after HTTP 200 headers (before any message event) -> retryable.
    await assert.rejects(
      run(() => ({ sse: [{ type: "ping" }], cut: true })),
      isConnRetry,
    );
    // Empty 200 SSE body and ping-only 200 SSE body -> retryable.
    await assert.rejects(
      run(() => ({ sse: [] })),
      isAnthropicRetry,
    );
    await assert.rejects(
      run(() => ({ sse: [{ type: "ping" }] })),
      isAnthropicRetry,
    );
    // Mid-stream SSE overloaded_error and api_error -> retryable.
    for (const type of ["overloaded_error", "api_error"]) {
      const sse = [...start, { type: "error", error: { type, message: "temporary" } }];
      await assert.rejects(
        run(() => ({ sse })),
        (err) => err instanceof Anthropic.APIError && err.status === undefined && err.retryable === true,
      );
    }
    // Mid-stream non-transient SSE error -> not retryable.
    const badSse = [...start, { type: "error", error: { type: "invalid_request_error", message: "bad input" } }];
    await assert.rejects(
      run(() => ({ sse: badSse })),
      (err) => err instanceof Anthropic.APIError && err.retryable === undefined,
    );
    // Pre-stream HTTP 500 / 401 -> not marked retryable by the adapter (SDK already handled HTTP retries).
    for (const status of [401, 500]) {
      const reply = { status, body: { type: "error", error: { type: "api_error", message: "boom" } } };
      await assert.rejects(
        run(() => reply),
        (err) => err instanceof Anthropic.APIError && err.status === status && err.retryable === undefined,
      );
    }
    // Pre-connect failure (refused port) -> not retryable.
    const closed = await stubServer(() => ({ body: {} }));
    const closedUrl = closed.url.replace(/\/v1$/, "");
    await closed.close();
    const refused = new AnthropicProvider({ client: new Anthropic({ apiKey: "k", baseURL: closedUrl, maxRetries: 0 }) });
    await assert.rejects(refused.sample(req, ctx()), (err) => err instanceof Anthropic.APIConnectionError && err.retryable === undefined);
    // Socket cut after message_stop already completed the response -> returns the message without retrying.
    const doneSse = [
      ...start,
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    const completed = await run(() => ({ sse: doneSse, cut: true }));
    assert.equal(textOf(completed), "half");
    // Stream read timeout (Undici UND_ERR_BODY_TIMEOUT wrapped in APIConnectionError) -> STREAM_STALLED so timeout retries cap at 2.
    const bodyTimeout = Object.assign(new Error("Body Timeout Error"), { code: "UND_ERR_BODY_TIMEOUT" });
    const stalledErr = new Anthropic.APIConnectionError({ cause: Object.assign(new TypeError("terminated"), { cause: bodyTimeout }) });
    const stalledClient = {
      beta: {
        messages: {
          stream() {
            return {
              async *[Symbol.asyncIterator]() {
                yield start[0];
                throw stalledErr;
              },
              finalMessage: async () => {
                throw stalledErr;
              },
            };
          },
        },
      },
    };
    await assert.rejects(
      new AnthropicProvider({ client: stalledClient }).sample(req, ctx()),
      (err) => err === stalledErr && err.retryable === true && err.code === "STREAM_STALLED",
    );
    // Frozen APIConnectionError -> rethrown intact rather than masked by a TypeError.
    const frozenErr = Object.freeze(new Anthropic.APIConnectionError({ message: "frozen cut" }));
    const frozenClient = {
      beta: {
        messages: {
          stream() {
            return {
              async *[Symbol.asyncIterator]() {
                yield start[0];
                throw frozenErr;
              },
              finalMessage: async () => {
                throw frozenErr;
              },
            };
          },
        },
      },
    };
    await assert.rejects(new AnthropicProvider({ client: frozenClient }).sample(req, ctx()), (err) => err === frozenErr);
    // User abort mid-stream (triggered deterministically on the first text delta) -> never retryable.
    const ctrl = new AbortController();
    let sawText = false;
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const ev of start) res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const client = new Anthropic({ apiKey: "k", baseURL: `http://127.0.0.1:${server.address().port}`, maxRetries: 0 });
      await assert.rejects(
        new AnthropicProvider({ client }).sample(req, {
          signal: ctrl.signal,
          emit: (e) => {
            if (e.type === "text") (sawText = true), ctrl.abort();
          },
        }),
        (err) => err instanceof Anthropic.APIUserAbortError && err.retryable === undefined,
      );
      assert.equal(sawText, true);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
