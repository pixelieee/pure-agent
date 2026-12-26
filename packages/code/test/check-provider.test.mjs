// Checking a provider by its model list (session/check-provider.ts), and the request of `pure --rpc` for it.
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { describe, test } from "node:test";
import { stubServer } from "../../../test/helpers.mjs";
import { checkProvider } from "../dist/session/check-provider.js";
import { client, tmp } from "./cli-harness.mjs";

const KEY = "typed-secret-0123456789";
const env = { X_API_KEY: KEY };
const own = (baseURL, api = "chat") => ({ x: { api, baseURL, keyEnv: "X_API_KEY" } });
const check = (baseURL, api, signal) => checkProvider("x", { env, providers: own(baseURL, api), compat: false }, signal);

/** What a check says when the endpoint answers its model list like this. */
async function answered(reply, api) {
  const stub = await stubServer(() => reply);
  try {
    return await check(stub.url, api);
  } finally {
    await stub.close();
  }
}
const models = { body: { data: [{ id: "m1" }, { id: "m2" }] } };
const error = (status, message) => ({ status, body: { error: { message } } });

describe("checking a provider", () => {
  test("a list of models: how many", async () => {
    for (const api of ["chat", "responses", "anthropic"]) assert.deepEqual(await answered(models, api), { result: "ok", models: 2 });
  });

  test("no model list is no failure", async () => {
    assert.deepEqual(await answered({ body: { data: [] } }), { result: "unknown" });
    assert.deepEqual(await answered(error(404, "no such route")), { result: "unknown", message: "x: 404 no such route" });
  });

  test("a refused key, also in Gemini's words", async () => {
    for (const reply of [
      error(401, "bad key"),
      error(403, "not for you"),
      { status: 400, body: [{ error: { message: "API key not valid. Please pass a valid API key." } }] },
    ]) {
      const { result, message } = await answered(reply);
      assert.equal(result, "key_refused", message);
    }
    assert.equal((await answered(error(401, "bad key"), "anthropic")).result, "key_refused");
  });

  test("an address where something else answers", async () => {
    assert.equal((await answered({ body: "<html>Welcome</html>" })).result, "wrong_address");
    assert.equal((await answered({ status: 301, body: "moved" })).result, "wrong_address");
  });

  test("another error of the endpoint", async () => {
    assert.deepEqual(await answered(error(400, "no")), { result: "failed", message: "x: 400 no" });
  });

  test("nobody listens there", async () => {
    // A port that was free a moment ago, for both kinds of client.
    const server = net.createServer();
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    const { port } = server.address();
    await new Promise((ok) => server.close(ok));
    for (const api of ["chat", "anthropic"]) {
      const { result, message } = await check(`http://127.0.0.1:${port}/v1`, api);
      assert.equal(result, "no_connection");
      assert.match(message, /ECONNREFUSED/);
      assert.doesNotMatch(message, new RegExp(port));
    }
  });

  test("no answer in time", async () => {
    const stop = new AbortController();
    const server = http.createServer(() => stop.abort()); // the time is up once it has been asked
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const said = await check(`http://127.0.0.1:${server.address().port}/v1`, "chat", stop.signal);
      assert.deepEqual(said, { result: "timed_out", message: "no answer in time" });
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("the endpoint's words come without the key and the address", async () => {
    const stub = await stubServer((r) => error(401, `${r.headers.authorization} refused at http://${r.headers.host}${r.url}`));
    try {
      const { message } = await check(stub.url);
      assert.match(message, /refused at/);
      for (const secret of [KEY, "127.0.0.1", new URL(stub.url).port, "/v1"]) assert.ok(!message.includes(secret), `${secret} in: ${message}`);
    } finally {
      await stub.close();
    }
  });

  test("--rpc: check_provider answers for each provider, and does not switch to it", async () => {
    const stub = await stubServer((r) => (r.headers.authorization === `Bearer ${KEY}` ? models : error(401, "bad key")));
    try {
      const c = await client(["-C", tmp()], { PURE_HOME: tmp() });
      const { provider } = await c.ask({ type: "state" });
      assert.equal((await c.ask({ type: "check_provider", name: "relay" })).message, "there is no provider relay");
      assert.equal((await c.ask({ type: "check_provider" })).type, "error");
      const { req: _r, ...none } = await c.ask({ type: "check_provider", name: "openai" });
      assert.deepEqual(none, { type: "provider_check", name: "openai", result: "no_key" });
      const relay = { type: "setup", provider: "relay", api: "chat", baseURL: stub.url, save: false };
      await c.ask({ ...relay, key: "wrong-key-0123456789" });
      const refused = await c.ask({ type: "check_provider", name: "relay" });
      assert.deepEqual([refused.type, refused.result, refused.message], ["provider_check", "key_refused", "relay: 401 bad key"]);
      await c.ask({ type: "setup", provider: "relay", key: KEY, save: false });
      const { req: _o, ...ok } = await c.ask({ type: "check_provider", name: "relay" });
      assert.deepEqual(ok, { type: "provider_check", name: "relay", result: "ok", models: 2 });
      assert.equal((await c.ask({ type: "state" })).provider, provider);
      await c.close();
      assert.doesNotMatch(c.output(), new RegExp(KEY));
    } finally {
      await stub.close();
    }
  });
});
