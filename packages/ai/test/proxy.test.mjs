// http.ts behind an HTTPS proxy. In its own file because using a proxy is a setting of the whole process.
import assert from "node:assert/strict";
import { once } from "node:events";
import net from "node:net";
import { after, describe, test } from "node:test";

/** A proxy that takes connections and never opens a tunnel: it ignores CONNECT, or accepts it and then says nothing. */
let answer = "";
const sockets = [];
const proxy = net.createServer((socket) => {
  sockets.push(socket);
  socket.on("error", () => {});
  socket.once("data", () => (answer ? socket.write(answer) : undefined));
  proxy.emit("asked", socket);
});
await new Promise((resolve) => proxy.listen(0, "127.0.0.1", resolve));
after(() => {
  for (const socket of sockets) socket.destroy();
  proxy.close();
});

const url = `http://127.0.0.1:${proxy.address().port}`;
for (const name of ["HTTPS_PROXY", "https_proxy"]) process.env[name] = url;
for (const name of ["NO_PROXY", "no_proxy"]) process.env[name] = "";
// Read when http.js loads, so it is imported after this. Agents take a proxy from Node 22.21 and 24.5 on.
process.env.NODE_USE_ENV_PROXY = "1";
const { send } = await import("../dist/providers/http.js");
const [major, minor] = process.versions.node.split(".").map(Number);
const skip = !(major > 24 || (major === 24 && minor >= 5) || (major === 22 && minor >= 21)) && "this Node cannot use a proxy";

const opts = { provider: "compat", baseURL: "https://model.invalid/v1", maxRetries: 0 };

describe("a proxy that never opens the tunnel", { skip }, () => {
  for (const [name, reply] of [
    ["ignores CONNECT", ""],
    ["goes silent during TLS", "HTTP/1.1 200 Connection established\r\n\r\n"],
  ]) {
    test(`${name}: an interrupt ends the request and closes the connection`, async () => {
      answer = reply;
      const abort = new AbortController();
      const asked = once(proxy, "asked");
      const sent = send(opts, "/responses", { body: {} }, { signal: abort.signal, emit: () => {} });
      const [socket] = await asked;
      const closed = once(socket, "close");
      abort.abort(new Error("interrupted"));
      await assert.rejects(sent, /interrupted/);
      await closed;
    });

    test(`${name}: the connect timeout ends the request and closes the connection`, async () => {
      answer = reply;
      const asked = once(proxy, "asked");
      const sent = send({ ...opts, connectTimeoutMs: 200 }, "/responses", { body: {} }, { signal: new AbortController().signal, emit: () => {} });
      const failed = assert.rejects(sent, /cannot connect \(CONNECT_TIMEOUT\)/);
      const [socket] = await asked;
      const closed = once(socket, "close");
      await failed;
      await closed;
    });
  }

  test("an interrupt before the request starts opens no connection", async () => {
    const before = sockets.length;
    const signal = AbortSignal.abort(new Error("interrupted"));
    await assert.rejects(send(opts, "/responses", { body: {} }, { signal, emit: () => {} }), /interrupted/);
    assert.equal(sockets.length, before);
  });
});
