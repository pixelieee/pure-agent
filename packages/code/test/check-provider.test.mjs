// Checking a provider by its model list (session/check-provider.ts), and the request of `pure --rpc` for it.
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { describe, test } from "node:test";
import { stubServer } from "../../../test/helpers.mjs";
import { withoutAddress } from "../dist/common/without-address.js";
import { checkProvider } from "../dist/session/check-provider.js";
import { client, tmp } from "./cli-harness.mjs";

const KEY = "typed-secret-0123456789";
const env = { X_API_KEY: KEY };
const own = (baseURL, api = "chat") => ({ x: { api, baseURL, keyEnv: "X_API_KEY" } });
const COMPAT = { providers: {}, compat: false };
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

  test("openai-compatible needs no key, but an address", async () => {
    const stub = await stubServer(() => models);
    const at = (env) => checkProvider("openai-compatible", { env, providers: {}, compat: false });
    try {
      assert.deepEqual(await at({ OPENAI_BASE_URL: stub.url }), { result: "ok", models: 2 });
    } finally {
      await stub.close();
    }
    assert.deepEqual(await at({}), { result: "wrong_address", message: "openai-compatible: OPENAI_BASE_URL is not set" });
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
    for (const api of ["chat", "responses", "anthropic"])
      for (const body of ["null", '{"data":{}}', "<html>Welcome</html>"]) {
        const { result, message } = await answered({ body, ...(body.startsWith("<") && { headers: { "content-type": "text/html" } }) }, api);
        if (api !== "anthropic" || !body.startsWith("{")) assert.equal(result, "wrong_address", `${api} ${body}`);
        assert.match(message ?? "unexpected model list", /unexpected model list/);
      }
  });

  test("an answer that has no end", async () => {
    const mb = Buffer.alloc(1024 * 1024, "x");
    const server = http.createServer((_, res) => {
      const more = () => {
        while (!res.destroyed && res.write(mb));
      };
      res.on("drain", more);
      more();
    });
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    try {
      const { result, message } = await check(`http://127.0.0.1:${server.address().port}/v1`);
      assert.deepEqual([result, message], ["wrong_address", "x: the model list is larger than 16 MB"]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("no address, or one that is none", async () => {
    for (const api of ["chat", "responses", "anthropic"])
      for (const address of ["no address", "localhost:9/v1", "ftp://127.0.0.1/v1"])
        assert.deepEqual(await check(address, api), { result: "wrong_address", message: "x: its address must start with http:// or https://" });
    const env = { OPENAI_API_KEY: KEY };
    assert.deepEqual(await checkProvider("openai-compatible", { ...COMPAT, env }), {
      result: "wrong_address",
      message: "openai-compatible: OPENAI_BASE_URL is not set",
    });
    const bad = { ...COMPAT, env: { ...env, OPENAI_BASE_URL: "localhost:9/v1" } };
    assert.equal((await checkProvider("openai", bad)).result, "wrong_address");
    assert.deepEqual(await check("http://me:pass-88@127.0.0.1:1", "anthropic"), {
      result: "wrong_address",
      message: "x: its address can't have a user name or a password",
    });
  });

  test("a busy endpoint is asked once", async () => {
    for (const api of ["chat", "anthropic"]) {
      let asked = 0;
      const stub = await stubServer(() => (asked++, { ...error(429, "slow down"), headers: { "retry-after": "20" } }));
      try {
        assert.equal((await check(stub.url, api)).result, "failed");
        assert.equal(asked, 1);
      } finally {
        await stub.close();
      }
    }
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

  test("nor any part of an address that may be private, in whatever form", async () => {
    const quote = async (address, words) => {
      const stub = await stubServer(() => (typeof words === "string" ? error(401, words) : words));
      try {
        const at = new URL(stub.url);
        const url = address.replace("HOST", at.host);
        const said = await check(url);
        assert.equal(said.result, typeof words === "string" ? "key_refused" : "wrong_address");
        return said.message;
      } finally {
        await stub.close();
      }
    };
    const path = "http://HOST/team%20blue/tok-5f2c9a/v1";
    assert.equal(await quote(path, "no route tok-5f2c9a here"), "x: 401 no route [address] here");
    assert.equal(await quote(path, "for TEAM BLUE and team%20blue"), "x: 401 for [address] and [address]");
    assert.equal(await quote(path, String.raw`{"url":"\/team%20blue\/tok-5f2c9a\/v1\/models"}`), 'x: 401 {"url":"[address]\\/models"}');
    // A page that is cut within the token.
    const page = `<html>${"a".repeat(200 - 6 - 6)}tok-5f2c9a</html>`;
    assert.match(await quote(path, { body: page }), /a\[address\]$/);
    for (const [address, words] of [
      ["http://HOST/v1?token=T-77", "the token T-77 is unknown"],
      ["http://me:pass-88@HOST/v1", `Basic ${Buffer.from("me:pass-88").toString("base64")} is refused`],
    ])
      assert.equal(await quote(address, words), "x: 401 (its words may hold parts of the address, so they are not shown)");
  });

  test("a word of the text that is also a part of the address stays", () => {
    const said = (text, address = "http://model:8080/chat/v1") => withoutAddress(text, address);
    assert.equal(said("The model api refused this key"), "The model api refused this key");
    assert.equal(said("no http://model:8080 nor model:8080 nor //model/x"), "no http://[address] nor [address] nor [address]/x");
    assert.equal(said("getaddrinfo ENOTFOUND model"), "getaddrinfo ENOTFOUND [address]");
    assert.equal(said("no chat model at /chat/completions or chat/v1"), "no chat model at /[address]/completions or [address]/v1");
    assert.equal(said("no route abcdefghijklmnopq", "http://h/abcdefghijklmnopq/v1"), "no route [address]");
    assert.equal(said("the gate-7 is shut", "http://gate-7/v1"), "the [address] is shut");
    assert.equal(said("failed again", "http://ai/v1"), "failed again");
  });

  test("parts of the address in other places than the endpoint's own", () => {
    const address = "https://llm.team.example.com:8443/t;tenant=blue-7/tok-0123456789abcdef/v1";
    const said = (text) => withoutAddress(text, address);
    assert.equal(said("no team.example.com, no example.com"), "no [address], no [address]");
    assert.equal(said("port 8443, not 18443"), "port [address], not 18443");
    assert.equal(said("tenant blue-7 is gone"), "tenant [address] is gone");
    assert.equal(said("token tok-01234567... is old, and so is 56789abcdef"), "token [address]... is old, and so is [address]");
    assert.equal(said("\u0130\u0130\u0130 tok-01234567 and more"), "\u0130\u0130\u0130 [address] and more");
    const long = said(`${"a ".repeat(2_000 - 6)}tok-0123456789abcdef${" b".repeat(100_000)}`);
    assert.ok(long.length < 4_100 && long.endsWith("a [address]"), long.slice(-40));
    assert.equal(withoutAddress("host 10.0.0.7 and 0.0.7", "http://10.0.0.7/v1"), "host [address] and 0.0.7");
  });

  test("the provider's name stays in front when it is a part of the address too", async () => {
    const stub = await stubServer(() => error(401, "gate-7 is shut"));
    try {
      const providers = { "gate-7": { api: "chat", baseURL: stub.url.replace("/v1", "/gate-7/v1") } };
      assert.equal((await checkProvider("gate-7", { env: {}, providers, compat: false })).message, "gate-7: 401 [address] is shut");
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
