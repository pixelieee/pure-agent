// Speech to text over OpenAI's transcription API, against a local stub. No network.
import assert from "node:assert/strict";
import net from "node:net";
import { describe, test } from "node:test";
import { AnthropicProvider, audioKind, ChatProvider, ProviderError, ResponsesProvider } from "@pure-agent/ai";
import { stubServer } from "../../../test/helpers.mjs";

const signal = new AbortController().signal;
/** Bytes that no text encoding keeps. */
const data = new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0xff, 0x0d, 0x0a]);
const recording = (o = {}) => ({ data, mediaType: "audio/webm", model: "gpt-transcribe", ...o });

/** A server that calls `answer` with the socket once a whole request has come. */
async function rawServer(answer) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    let text = "";
    socket.on("error", () => {});
    socket.on("data", (d) => {
      text += d.toString("latin1");
      const head = text.indexOf("\r\n\r\n");
      const length = Number(/content-length: (\d+)/i.exec(text)?.[1]);
      if (head > 0 && text.length === head + 4 + length) answer(socket);
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    url: `http://127.0.0.1:${server.address().port}/v1`,
    close() {
      for (const s of sockets) s.destroy();
      server.close();
    },
  };
}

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

  test("an answer that is too large is not read to its end, and an error names the model that was asked for", async () => {
    const stub = await stubServer((_, n) =>
      n === 1 ? { body: { text: "a".repeat(5 * 1024 * 1024) } } : { status: 404, body: { error: { message: "no whisper-9000x here" } } },
    );
    try {
      await assert.rejects(
        new ChatProvider({ name: "relay", baseURL: stub.url }).transcribe(recording(), signal),
        /^ProviderError: relay: the answer is larger than 4 MB$|^Error: relay: the answer is larger than 4 MB$/,
      );
      const inAddress = new ChatProvider({ name: "relay", baseURL: `${stub.url}/whisper-9000x` });
      await assert.rejects(inAddress.transcribe(recording({ model: "whisper-9000x" }), signal), /404 no whisper-9000x here/);
    } finally {
      await stub.close();
    }
  });

  test("an answer that stops half way ends in a ProviderError, and an interrupt ends the wait", async () => {
    const { url, close } = await rawServer((socket) => {
      socket.write('HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: 50\r\n\r\n{"text":');
      if (cut) socket.end();
    });
    let cut = false;
    try {
      const provider = new ChatProvider({ name: "relay", baseURL: url, idleTimeoutMs: 40 });
      const fails = (expected) =>
        assert.rejects(provider.transcribe(recording(), signal), (e) => e instanceof ProviderError && expected.test(e.message));
      await fails(/^relay: the answer stalled \(nothing for 0 s\)$/);
      cut = true;
      await fails(/^relay: the answer broke off \(.+\)$/);
      cut = false;
      const stop = new AbortController();
      const waiting = new ChatProvider({ baseURL: url }).transcribe(recording(), stop.signal);
      stop.abort(new Error("enough"));
      await assert.rejects(waiting, /enough/);
    } finally {
      close();
    }
  });

  test("a host that may have worked on the recording doesn't get it again", async () => {
    let got = 0;
    let answer;
    const { url, close } = await rawServer((socket) => (got++, answer(socket)));
    try {
      const provider = new ChatProvider({ baseURL: url, idleTimeoutMs: 40, retryBaseMs: 1 });
      const fails = (expected) => assert.rejects(provider.transcribe(recording(), signal), expected);
      answer = () => {};
      await fails({ code: "ANSWER_TIMEOUT" });
      assert.equal(got, 1, "no answer");
      answer = (socket) => socket.resetAndDestroy();
      await fails({ code: "ECONNRESET" });
      assert.equal(got, 2, "a connection that is reset");
      answer = (socket) => socket.end("HTTP/1.1 500 Oops\r\ncontent-length: 0\r\n\r\n");
      await fails({ status: 500 });
      assert.equal(got, 3, "a 500");
    } finally {
      close();
    }
  });

  test("the wait for an answer begins when the upload is through", async () => {
    // The host rests after every MB, so the upload takes longer than the limit, and what the system holds for it much less.
    const MB = 1024 * 1024;
    let taken = 0;
    let rests = 0;
    const large = new Uint8Array(32 * MB);
    const server = net.createServer((socket) => {
      socket.on("data", (piece) => {
        taken += piece.length;
        if (socket.writableEnded) return;
        if (taken > large.length) socket.end('HTTP/1.1 200 OK\r\ncontent-length: 14\r\n\r\n{"text":"all"}');
        else if (taken > (rests + 1) * MB) {
          rests++;
          socket.pause();
          setTimeout(() => socket.resume(), 50);
        }
      });
    });
    await new Promise((done) => server.listen(0, "127.0.0.1", done));
    try {
      const provider = new ChatProvider({ baseURL: `http://127.0.0.1:${server.address().port}/v1`, idleTimeoutMs: 1000 });
      const began = Date.now();
      assert.equal(await provider.transcribe(recording({ data: large }), signal), "all");
      assert.ok(Date.now() - began > 1000, "the upload took longer than the limit");
    } finally {
      server.close();
    }
  });

  test("what a browser adds to the kind of recording doesn't matter", async () => {
    assert.deepEqual(["audio/webm;codecs=opus", " Audio/MP4 ; codecs=mp4a.40.2", "audio/ogg", "video/webm", "constructor", ""].map(audioKind), [
      "audio/webm",
      "audio/mp4",
      "audio/ogg",
      undefined,
      undefined,
      undefined,
    ]);
    const stub = await stubServer(() => ({ body: { text: "hello" } }));
    try {
      await new ChatProvider({ baseURL: stub.url }).transcribe(recording({ mediaType: "audio/webm;codecs=opus" }), signal);
      const file = stub.requests[0].body.get("file");
      assert.deepEqual([file.name, file.type], ["recording.webm", "audio/webm"]);
    } finally {
      await stub.close();
    }
  });

  test("the Messages API has no speech to text", () => assert.equal(AnthropicProvider.prototype.transcribe, undefined));
});
