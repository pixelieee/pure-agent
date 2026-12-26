// Speech to text over OpenAI's transcription API, against a local stub. No network.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { AnthropicProvider, ChatProvider, ProviderError, ResponsesProvider } from "@pure-agent/ai";
import { stubServer } from "../../../test/helpers.mjs";

const signal = new AbortController().signal;
/** Bytes that no text encoding keeps. */
const data = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0xff, 0x0d, 0x0a]);
const recording = (o = {}) => ({ data, mediaType: "audio/webm", model: "gpt-transcribe", ...o });

describe("transcribe", () => {
  test("sends the recording as a file, with the model, and returns the words", async () => {
    const stub = await stubServer(() => ({ body: { text: " add a retry \n" } }));
    try {
      for (const Provider of [ChatProvider, ResponsesProvider]) {
        const provider = new Provider({ baseURL: stub.url, apiKey: "test-key" });
        assert.equal(await provider.transcribe(recording(), signal), "add a retry");
        const r = stub.requests.at(-1);
        assert.deepEqual([r.method, r.url, r.headers.authorization], ["POST", "/v1/audio/transcriptions", "Bearer test-key"]);
        assert.deepEqual([...r.body.keys()].sort(), ["file", "model", "response_format"]);
        assert.deepEqual([r.body.get("model"), r.body.get("response_format")], ["gpt-transcribe", "json"]);
        const file = r.body.get("file");
        assert.deepEqual([file.name, file.type], ["recording.webm", "audio/webm"]);
        assert.deepEqual(new Uint8Array(await file.arrayBuffer()), data);
      }
    } finally {
      await stub.close();
    }
  });

  test("a busy host gets the same recording again", async () => {
    const stub = await stubServer((_, n) => (n === 1 ? { status: 503, body: { error: { message: "busy" } } } : { body: { text: "hello" } }));
    try {
      const provider = new ChatProvider({ baseURL: stub.url, retryBaseMs: 1 });
      assert.equal(await provider.transcribe(recording(), signal), "hello");
      assert.equal(stub.requests.length, 2);
      assert.deepEqual(new Uint8Array(await stub.requests[1].body.get("file").arrayBuffer()), data);
    } finally {
      await stub.close();
    }
  });

  test("an answer without words, a refusal and an unknown kind of recording are ProviderErrors", async () => {
    const bodies = [{ body: "null" }, { body: { segments: [] } }, { status: 404, body: { error: { message: "no such model" } } }];
    const stub = await stubServer((_, n) => bodies[n - 1]);
    try {
      const provider = new ChatProvider({ name: "relay", baseURL: stub.url, apiKey: "test-key" });
      const fails = (message, r = recording()) =>
        assert.rejects(provider.transcribe(r, signal), (err) => err instanceof ProviderError && err.message === message);
      await fails("relay: unexpected transcript: it has no text");
      await fails("relay: unexpected transcript: it has no text");
      await fails("relay: 404 no such model");
      await fails("relay: cannot transcribe toString", recording({ mediaType: "toString" }));
      assert.equal(stub.requests.length, 3);
    } finally {
      await stub.close();
    }
  });

  test("the Messages API has no speech to text", () => assert.equal(AnthropicProvider.prototype.transcribe, undefined));
});
