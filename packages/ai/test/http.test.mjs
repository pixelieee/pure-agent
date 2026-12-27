// The HTTP transport for non-Anthropic providers, against a local stub. No network.
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { describe, test } from "node:test";
import { ChatProvider, ContextOverflowError, ProviderError, ResponsesProvider } from "@pure-agent/ai";
import { events, idleTimeout, send, warm } from "../dist/providers/http.js";
import { stubServer } from "../../../test/helpers.mjs";

const opts = (baseURL, o = {}) => ({ provider: "compat", baseURL, apiKey: "test-key", retryBaseMs: 1, ...o });
const ctx = (log = []) => ({ signal: new AbortController().signal, emit: (e) => log.push(e) });
const collect = async (o, res) => {
  const out = [];
  for await (const ev of events(o, res, new AbortController().signal)) out.push(ev);
  return out;
};

describe("http transport", () => {
  test("sends JSON with the key, and returns an OK response", async () => {
    const stub = await stubServer(() => ({ body: { ok: true } }));
    try {
      const res = await send(opts(stub.url + "/"), "/chat/completions", { body: { a: 1 } }, ctx());
      assert.deepEqual(await res.json(), { ok: true });
      const [r] = stub.requests;
      assert.equal(r.url, "/v1/chat/completions");
      assert.equal(r.method, "POST");
      assert.equal(r.headers.authorization, "Bearer test-key");
      assert.deepEqual(r.body, { a: 1 });
    } finally {
      await stub.close();
    }
  });

  test("retries 503 and 429 with retry-after, announcing each retry", async () => {
    const stub = await stubServer((_, n) =>
      n === 1
        ? { status: 503, body: { error: { message: "busy" } } }
        : n === 2
          ? { status: 429, body: { error: { message: "slow" } }, headers: { "retry-after": "0" } }
          : { body: {} },
    );
    try {
      const log = [];
      await send(opts(stub.url), "/x", { body: {} }, ctx(log));
      assert.deepEqual(log, [
        { type: "retry", reason: "retrying (2/11) after 503 busy" },
        { type: "retry", reason: "retrying (3/11) after 429 slow" },
      ]);
    } finally {
      await stub.close();
    }
  });

  test("does not retry a long retry-after, a spent quota, or a client error", async () => {
    const replies = [
      { status: 429, body: { error: { message: "later" } }, headers: { "retry-after": "3600" } },
      { status: 429, body: { error: { message: "You exceeded your quota", code: "insufficient_quota" } } },
      { status: 400, body: { error: { message: "bad", code: "invalid_argument" } } },
    ];
    for (const reply of replies) {
      const stub = await stubServer(() => reply);
      try {
        await assert.rejects(send(opts(stub.url), "/x", { body: {} }, ctx()), (e) => e instanceof ProviderError && e.status === reply.status);
        assert.equal(stub.requests.length, 1, reply.body.error.message);
      } finally {
        await stub.close();
      }
    }
  });

  test("gives up after the retry budget and keeps the last error", async () => {
    const stub = await stubServer(() => ({ status: 502, body: "Bad Gateway", headers: { "content-type": "text/plain" } }));
    try {
      const log = [];
      await assert.rejects(send(opts(stub.url, { maxRetries: 2 }), "/x", { body: {} }, ctx(log)), { message: "compat: 502 Bad Gateway" });
      assert.equal(stub.requests.length, 3);
      assert.equal(log.length, 2);
    } finally {
      await stub.close();
    }
  });

  test("a refused connection is retried, then reported without the URL", async () => {
    const stub = await stubServer(() => ({ body: {} }));
    await stub.close(); // nothing listens there now
    const log = [];
    await assert.rejects(send(opts(stub.url, { maxRetries: 1 }), "/x", { body: {} }, ctx(log)), (e) => {
      assert.match(e.message, /^compat: cannot connect \(ECONNREFUSED\)/);
      assert.ok(!e.message.includes("127.0.0.1"));
      assert.equal(e.retryable, undefined); // a refused port won't clear: the turn is not sent again
      return true;
    });
    assert.equal(log.length, 1);
  });

  test("a connection reset outlasting the budget is retryable, so the agent sends the turn again", async () => {
    const server = net.createServer((socket) => socket.on("data", () => socket.resetAndDestroy()));
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${server.address().port}/v1`;
      await assert.rejects(send(opts(url, { maxRetries: 1 }), "/x", { body: {} }, ctx()), (e) => {
        assert.match(e.message, /^compat: cannot connect \((ECONNRESET|UND_ERR_SOCKET)\)/);
        assert.equal(e.retryable, true);
        return true;
      });
    } finally {
      server.close();
    }
  });

  test("default retries: ten after dropped connections, two after no answer, and the error says how many", async () => {
    let n = 0;
    const drop = net.createServer((socket) => socket.on("error", () => {}).on("data", () => (n++, socket.resetAndDestroy())));
    const silent = http.createServer(() => n++);
    for (const [server, retries, o] of [
      [drop, 10, {}],
      [silent, 2, { idleTimeoutMs: 50 }],
      [silent, 1, { idleTimeoutMs: 50, maxRetries: 1 }],
      [silent, 2, { idleTimeoutMs: 50, maxRetries: 5 }],
    ]) {
      n = 0;
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const log = [];
      try {
        const err = await send(opts(`http://127.0.0.1:${server.address().port}/v1`, o), "/x", { body: {} }, ctx(log)).catch((e) => e);
        assert.ok(err instanceof ProviderError && err.retryable, String(err));
        assert.deepEqual([n, log.length, err.retries, err.timeouts], [retries + 1, retries, retries, server === silent ? retries : undefined]);
        assert.ok(log[0].reason.startsWith(`retrying (2/${retries + 1}) after `), log[0].reason);
      } finally {
        server.closeAllConnections?.();
        await new Promise((resolve) => server.close(resolve));
      }
    }
  });

  test("retries of all kinds count together; a stream's error says how many it took", async () => {
    // The connection drops `drops` times, then come `busy` 429s, then a stream that is cut.
    const run = async (drops, busy) => {
      let n = 0;
      const server = http.createServer((req, res) => {
        n++;
        if (n <= drops) return req.socket.resetAndDestroy();
        if (n <= drops + busy) return res.writeHead(429, { "retry-after": "0" }).end("slow");
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: {}\n\n", () => res.destroy());
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      const log = [];
      try {
        const o = opts(`http://127.0.0.1:${server.address().port}/v1`);
        const read = async () => collect(o, await send(o, "/x", { body: {} }, ctx(log)));
        const err = await read().catch((e) => e);
        return { n, err, log: log.map((e) => /\((.*?)\)/.exec(e.reason)[1]) };
      } finally {
        server.closeAllConnections();
        server.close();
      }
    };
    const ok = await run(5, 3);
    assert.match(ok.err.message, /the stream broke off/);
    assert.deepEqual([ok.n, ok.err.retries], [9, 8]);
    assert.deepEqual(ok.log, ["2/11", "3/11", "4/11", "5/11", "6/11", "7/11", "8/11", "9/11"]);
    const busy = await run(1, 14);
    assert.deepEqual([busy.n, busy.err.status, busy.err.retryable], [11, 429, undefined]);
    const all = await run(9, 3);
    assert.deepEqual([all.n, all.err.status], [11, 429]);
  });

  test("a model list is not retried for as long as a turn: three times after a dropped connection", async () => {
    for (const Provider of [ChatProvider, ResponsesProvider]) {
      let n = 0;
      const server = http.createServer((req) => (n++, req.socket.resetAndDestroy()));
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      try {
        const baseURL = `http://127.0.0.1:${server.address().port}/v1`;
        await assert.rejects(new Provider({ name: "compat", baseURL, apiKey: "k", retryBaseMs: 1 }).listModels(), /cannot connect \(ECONNRESET\)/);
        assert.equal(n, 4);
      } finally {
        server.close();
      }
    }
  });

  test("error bodies: JSON with a code, or plain text", async () => {
    const stub = await stubServer((_, n) =>
      n === 1
        ? { status: 401, body: "Consumer authentication failed.", headers: { "content-type": "text/plain" } }
        : {
            status: 404,
            body: { error: { message: "The requested model does not exist.", type: "invalid_request_error", code: "model_not_found" } },
            headers: { "content-type": "text/plain" },
          },
    );
    try {
      await assert.rejects(send(opts(stub.url), "/x", { body: {} }, ctx()), { message: "compat: 401 Consumer authentication failed.", status: 401 });
      await assert.rejects(send(opts(stub.url), "/x", { body: {} }, ctx()), {
        message: "compat: 404 The requested model does not exist.",
        code: "model_not_found",
      });
    } finally {
      await stub.close();
    }
  });

  test("an interrupt stops a retry wait", async () => {
    const stub = await stubServer(() => ({ status: 503, body: {}, headers: { "retry-after": "30" } }));
    try {
      const ctrl = new AbortController();
      const started = Date.now();
      setTimeout(() => ctrl.abort(), 50);
      await assert.rejects(send(opts(stub.url), "/x", { body: {} }, { signal: ctrl.signal, emit() {} }));
      assert.ok(Date.now() - started < 5000);
    } finally {
      await stub.close();
    }
  });

  test("SSE: events split mid-line, CRLF, event names, multi-line data, comments; ends at [DONE]", async () => {
    const payload =
      ': keep-alive\r\nevent: response.created\r\ndata: {"a":\r\ndata: 1}\r\n\r\ndata: {"b":2}\n\ndata: [DONE]\n\ndata: {"after":1}\n\n';
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      (async () => {
        for (let i = 0; i < payload.length; i += 5) res.write(payload.slice(i, i + 5));
        res.end();
      })();
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const o = opts(`http://127.0.0.1:${server.address().port}`);
      const res = await send(o, "/s", { method: "GET" }, ctx());
      assert.deepEqual(await collect(o, res), [{ event: "response.created", data: '{"a":\n1}' }, { data: '{"b":2}' }]);
    } finally {
      server.close();
    }
  });

  test("proxy: useEnvProxy routes fetch through HTTP_PROXY; without it, a failed connect says how", async () => {
    const seen = [];
    const proxy = http.createServer((req, res) => (seen.push(req.url), res.end('{"via":"proxy"}')));
    await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
    const proxyURL = `http://127.0.0.1:${proxy.address().port}`;
    const mod = new URL("../dist/providers/http.js", import.meta.url).href;
    const script = (use) => `
      import { useEnvProxy, send } from ${JSON.stringify(mod)};
      const on = ${use} ? useEnvProxy() : false;
      const o = { provider: "compat", baseURL: "http://pure-test.invalid/v1", maxRetries: 0 };
      try { const res = await send(o, "/models", { method: "GET" }, { signal: new AbortController().signal, emit() {} }); console.log(JSON.stringify({ on, body: await res.json() })); }
      catch (e) { console.log(JSON.stringify({ on, error: e.message })); }`;
    const env = { ...process.env, HTTP_PROXY: proxyURL, HTTPS_PROXY: proxyURL, NO_PROXY: "", NODE_USE_ENV_PROXY: "" };
    const { execFile } = await import("node:child_process");
    const run = (use) =>
      new Promise((resolve, reject) =>
        execFile(process.execPath, ["--input-type=module", "-e", script(use)], { windowsHide: true, env, timeout: 30000 }, (err, out) =>
          err ? reject(err) : resolve(JSON.parse(out)),
        ),
      );
    try {
      const off = await run(false);
      assert.match(off.error, /^compat: cannot connect .*NODE_USE_ENV_PROXY=1/);
      const on = await run(true);
      if (!on.on) return; // this Node has no http.setGlobalProxyFromEnv (before 24)
      assert.deepEqual(on.body, { via: "proxy" }, on.error);
      assert.deepEqual(seen, ["http://pure-test.invalid/v1/models"]);
    } finally {
      proxy.close();
    }
  });

  test("connections: kept alive, warmed ahead, and timed out only while connecting", async () => {
    // One TCP connection serves warm() and the two requests after it. Headers that take longer than the
    // connect timeout (the warm-up on a fresh connection, then /slow) are not cut off.
    let connections = 0;
    const slow = new Set(["/models", "/slow"]); // warm() asks for /models
    const server = http.createServer((req, res) => setTimeout(() => res.end('{"ok":true}'), slow.has(req.url) ? 300 : 0));
    server.on("connection", () => connections++);
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const o = opts(`http://127.0.0.1:${server.address().port}`, { connectTimeoutMs: 100 });
    try {
      // The request starts while the warm-up is still waiting for its answer, and waits for it to free the connection.
      const warmUp = warm(o);
      assert.deepEqual(await (await send(o, "/a", { body: {} }, ctx())).json(), { ok: true });
      await warmUp;
      // An interrupt doesn't wait for a warm-up.
      const stop = new AbortController();
      const pending = warm(o);
      stop.abort(new Error("interrupted"));
      await assert.rejects(send(o, "/a", { body: {} }, { signal: stop.signal, emit() {} }), /interrupted/);
      await pending;
      assert.deepEqual(await (await send(o, "/slow", { method: "GET" }, ctx())).json(), { ok: true });
      assert.equal(connections, 1);
    } finally {
      server.closeAllConnections();
      server.close();
    }
    // A TLS handshake that never finishes is given up on after connectTimeoutMs, and retried.
    const silent = net.createServer(() => {});
    await new Promise((r) => silent.listen(0, "127.0.0.1", r));
    const log = [];
    const start = Date.now();
    try {
      const tlsOpts = opts(`https://127.0.0.1:${silent.address().port}`, { connectTimeoutMs: 150, maxRetries: 1 });
      await assert.rejects(send(tlsOpts, "/x", { body: {} }, ctx(log)), /^ProviderError: compat: cannot connect \(CONNECT_TIMEOUT\)/);
      assert.equal(log.length, 1);
      assert.ok(Date.now() - start < 5000);
      await warm(tlsOpts); // never throws
    } finally {
      silent.close();
    }
  });

  test("a request that gets no answer times out and is sent again on a new connection", async () => {
    let n = 0;
    const server = http.createServer((req, res) => {
      if (++n === 1) return; // read, never answered: a connection that died after the request went out
      res.writeHead(200, { "content-type": "application/json" });
      res.end('{"ok":true}');
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const log = [];
      const start = Date.now();
      const o = opts(`http://127.0.0.1:${server.address().port}/v1`, { idleTimeoutMs: 300 });
      const res = await send(o, "/x", { body: {} }, ctx(log));
      assert.deepEqual(await res.json(), { ok: true });
      assert.deepEqual(log, [{ type: "retry", reason: "retrying (2/3) after no answer (nothing for 0 s)" }]);
      assert.ok(Date.now() - start < 5000);
      // With no retries left the error says what happened, and the agent loop may send the turn again.
      n = 0;
      const err = await send({ ...o, maxRetries: 0 }, "/x", { body: {} }, ctx()).catch((e) => e);
      assert.ok(err instanceof ProviderError && err.retryable, String(err));
      assert.match(err.message, /^compat: no answer/);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("how long a request may get nothing back: 60 s for OpenAI's own API, 120 s elsewhere, or as set", () => {
    assert.equal(idleTimeout({ provider: "openai", baseURL: "https://api.openai.com/v1" }), 60_000);
    assert.equal(idleTimeout({ provider: "compat", baseURL: "https://gateway.example/v1" }), 120_000);
    assert.equal(idleTimeout({ provider: "openai", baseURL: "https://api.openai.com/v1", idleTimeoutMs: 5000 }), 5000);
  });

  test("SSE: a stalled stream times out; a cut one is reported", async () => {
    const hang = await stubServer(() => ({ hang: true }));
    try {
      const o = opts(hang.url, { idleTimeoutMs: 100 });
      await assert.rejects(collect(o, await send(o, "/x", { body: {} }, ctx())), /compat: the stream stalled/);
    } finally {
      await hang.close();
    }
    const cut = await stubServer(() => ({ sse: [{ x: 1 }], cut: true }));
    try {
      const o = opts(cut.url);
      const seen = [];
      await assert.rejects(
        (async () => {
          for await (const ev of events(o, await send(o, "/x", { body: {} }, ctx()), new AbortController().signal)) seen.push(ev);
        })(),
        /compat: the stream broke off/,
      );
      assert.deepEqual(seen, [{ data: '{"x":1}' }]);
    } finally {
      await cut.close();
    }
  });

  test("a stalled error response body times out while slow or large JSON error bodies still parse and aborts stop immediately (#220)", async () => {
    let n = 0;
    const ctrl = new AbortController();
    const abortErr = new Error("stopped");
    const server = http.createServer((_req, res) => {
      n++;
      if (n === 1) {
        res.writeHead(503, "Service Unavailable", { "content-type": "text/plain" });
        res.flushHeaders();
        return; // headers sent, body stalls
      }
      if (n === 2) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end('{"ok":true}');
        return;
      }
      if (n === 3) {
        res.writeHead(400, { "content-type": "text/plain" });
        res.flushHeaders();
        return;
      }
      if (n === 4) {
        res.writeHead(503, { "content-type": "text/plain" });
        res.write("busy", () => setTimeout(() => ctrl.abort(abortErr), 20));
        return;
      }
      if (n === 5) {
        // Slowly trickling valid JSON (total > idleTimeoutMs, each gap < idleTimeoutMs) keeps insufficient_quota.
        res.writeHead(429, { "content-type": "application/json" });
        const payload = JSON.stringify({ error: { message: "quota spent", code: "insufficient_quota" } });
        const parts = [payload.slice(0, 18), payload.slice(18, 36), payload.slice(36, 54), payload.slice(54)];
        parts.forEach((p, i) => setTimeout(() => (i === parts.length - 1 ? res.end(p) : res.write(p)), i * 45));
        return;
      }
      // Large (> 64 KiB) valid JSON error body keeps context_length_exceeded -> ContextOverflowError.
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: "x".repeat(150_000), error: { message: "too long", code: "context_length_exceeded" } }));
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    try {
      const o = opts(`http://127.0.0.1:${server.address().port}/v1`, { idleTimeoutMs: 120 });
      // 1) Stalled 503 body times out at idleTimeoutMs, cancels the body, and retries cleanly.
      const log = [];
      const res = await send(o, "/x", { body: {} }, { signal: AbortSignal.timeout(3000), emit: (e) => log.push(e) });
      assert.deepEqual(await res.json(), { ok: true });
      assert.equal(log.length, 1);
      assert.match(log[0].reason, /503 Service Unavailable/);
      // 2) Stalled 400 body times out at idleTimeoutMs and rejects with ProviderError(400) instead of hanging.
      const err400 = await send(o, "/x", { body: {} }, { signal: AbortSignal.timeout(3000), emit() {} }).catch((e) => e);
      assert.ok(err400 instanceof ProviderError && err400.status === 400, String(err400));
      // 3) Aborting while an error body is being read stops immediately instead of retrying.
      const started = Date.now();
      const got = await send({ ...o, idleTimeoutMs: 30_000 }, "/x", { body: {} }, { signal: ctrl.signal, emit() {} }).catch((e) => e);
      assert.ok(got === abortErr || (got?.name === "AbortError" && got?.cause === abortErr), String(got));
      assert.ok(Date.now() - started < 2000);
      assert.equal(n, 4);
      // 4) Slow-trickling 429 JSON error body completes under per-read idle timeout and preserves insufficient_quota (no retry).
      const quota = await send({ ...o, maxRetries: 1 }, "/x", { body: {} }, { signal: AbortSignal.timeout(3000), emit() {} }).catch((e) => e);
      assert.ok(quota instanceof ProviderError && quota.status === 429 && quota.code === "insufficient_quota", String(quota));
      assert.equal(n, 5);
      // 5) Large JSON 400 error body is not truncated and still maps to ContextOverflowError.
      const overflow = await send(o, "/x", { body: {} }, { signal: AbortSignal.timeout(3000), emit() {} }).catch((e) => e);
      assert.ok(overflow instanceof ContextOverflowError && overflow.code === "context_length_exceeded", String(overflow));
      assert.equal(n, 6);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("a model list or an error that never ends is read up to a limit, and its connection closed", async () => {
    // Megabytes of a JSON text without an end, for as long as somebody reads.
    let closed = 0;
    const server = http.createServer((req, res) => {
      const more = () => {
        while (!res.destroyed && res.write("x".repeat(1024 * 1024)));
      };
      res.writeHead(req.url.includes("refused") ? 400 : 200, { "content-type": "application/json" });
      res.write('{"data":[{"id":"');
      res.on("drain", more).on("close", () => closed++);
      more();
    });
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const at = (path) => opts(`http://127.0.0.1:${server.address().port}/${path}`);
      for (const Adapter of [ChatProvider, ResponsesProvider]) {
        await assert.rejects(new Adapter(at("v1")).listModels(), /: the model list is larger than 16 MB$/);
        await assert.rejects(new Adapter(at("refused")).listModels(), /: 400 /);
      }
      while (closed < 4) await new Promise((ok) => setImmediate(ok));
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});
