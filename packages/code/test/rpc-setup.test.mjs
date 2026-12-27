// Setting up a provider with the requests of `pure --rpc` (modes/rpc-requests.ts): `needsSetup`, setup and providers.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { stubServer } from "../../../test/helpers.mjs";
import { api, baseURL, client, tmp, toolThenDone } from "./cli-harness.mjs";

describe("--rpc: setting up a provider", () => {
  const KEY = "typed-secret-0123456789";
  /** A machine with no credentials at all, and its files in `home`. */
  const bare = (home = tmp()) => ({
    home,
    env: {
      PURE_HOME: home,
      ANTHROPIC_API_KEY: "",
      ANTHROPIC_AUTH_TOKEN: "",
      ANTHROPIC_BASE_URL: "",
      ANTHROPIC_CONFIG_DIR: home,
      ANTHROPIC_PROFILE: "",
    },
  });
  const read = (home, name) => (fs.existsSync(path.join(home, name)) ? JSON.parse(fs.readFileSync(path.join(home, name), "utf8")) : undefined);

  test("with no credentials it starts, says so, and takes a key for this session only", async () => {
    const { home, env } = bare();
    api.reply = () => ({ text: "hello" });
    api.models = [{ id: "claude-a" }];
    const c = await client(["-C", tmp()], { ...env, ANTHROPIC_BASE_URL: baseURL });
    assert.deepEqual([c.ready.needsSetup, c.ready.provider, c.ready.model], [true, null, null]);
    const state = await c.ask({ type: "state" });
    assert.deepEqual([state.provider, state.model], [null, null]);
    assert.deepEqual((await c.ask({ type: "sessions" })).sessions, []);
    assert.equal((await c.ask({ type: "prompt", content: "hi" })).message, "no provider is set up");
    assert.deepEqual((await c.ask({ type: "providers" })).providers, [
      { name: "openai", configured: false, baseURLSet: false },
      { name: "anthropic", configured: false, baseURLSet: true },
    ]);
    const set = await c.ask({ type: "setup", provider: "anthropic", key: ` ${KEY}\n`, model: "claude-a", save: false });
    assert.deepEqual([set.type, set.provider, set.model], ["state", "anthropic", "claude-a"]);
    assert.deepEqual((await c.ask({ type: "models" })).models, [{ provider: "anthropic", id: "claude-a" }]);
    assert.equal((await c.run("hi")).result, "hello");
    await c.close();
    assert.deepEqual([read(home, "credentials.json"), read(home, "config.json")], [undefined, undefined]);
    assert.doesNotMatch(c.output(), new RegExp(KEY));
  });

  test("a new endpoint: its models can be listed before one is chosen, and saved it is there at the next start", async () => {
    const { home, env } = bare();
    const stub = await stubServer(() => ({ body: { data: [{ id: "m1" }, { id: "m2" }] } }));
    try {
      // Another provider's list is at hand from an earlier run: the new one's must not be missing for that.
      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ providers: { local: { api: "chat", baseURL: `${stub.url}/local` } } }));
      const first = await client(["-C", tmp()], env);
      await first.ask({ type: "models" });
      await first.close();

      const c = await client(["-C", tmp()], env);
      const relay = { type: "setup", provider: "relay", api: "chat", baseURL: stub.url, key: KEY, save: true };
      assert.equal((await c.ask(relay)).provider, null, "no model yet, so it is not in use");
      const { models } = await c.ask({ type: "models" });
      assert.deepEqual(
        models.filter((m) => m.provider === "relay").map((m) => m.id),
        ["m1", "m2"],
      );
      assert.equal(stub.requests.at(-1).headers.authorization, `Bearer ${KEY}`);
      const set = await c.ask({ type: "setup", provider: "relay", model: "m2", save: true });
      assert.deepEqual([set.provider, set.model], ["relay", "m2"], "the key it has is kept");
      await c.close();
      assert.deepEqual(read(home, "credentials.json"), { RELAY_API_KEY: KEY });
      const config = read(home, "config.json");
      assert.deepEqual([config.provider, config.model], ["relay", "m2"]);
      assert.deepEqual(config.providers.relay, { api: "chat", baseURL: stub.url, keyEnv: "RELAY_API_KEY", model: "m2" });

      const next = await client(["-C", tmp()], env);
      assert.deepEqual([next.ready.provider, next.ready.model, "needsSetup" in next.ready], ["relay", "m2", false]);
      const { providers } = await next.ask({ type: "providers" });
      assert.deepEqual(providers.at(-1), { name: "relay", configured: true, baseURLSet: true });
      await next.close();
      for (const run of [first, c, next]) {
        assert.doesNotMatch(run.output(), new RegExp(KEY));
        assert.ok(!run.output().includes(stub.url), "nor the address");
      }
    } finally {
      await stub.close();
    }
  });

  test("Anthropic credentials that are no key count: a token, or a header in ANTHROPIC_CUSTOM_HEADERS", async () => {
    api.reply = () => ({ text: "hello" });
    const { env } = bare();
    for (const own of [{ ANTHROPIC_AUTH_TOKEN: KEY }, { ANTHROPIC_CUSTOM_HEADERS: `x-team: a\nAuthorization: Bearer ${KEY}` }]) {
      const c = await client(["-C", tmp()], { ...env, ANTHROPIC_BASE_URL: baseURL, ...own });
      assert.deepEqual([c.ready.provider, "needsSetup" in c.ready], ["anthropic", false]);
      assert.equal((await c.ask({ type: "providers" })).providers[1].configured, true);
      assert.equal((await c.run("hi")).result, "hello");
      assert.equal((await c.ask({ type: "setup", provider: "anthropic", model: "claude-a", save: false })).model, "claude-a", "without a key");
      await c.close();
      assert.doesNotMatch(c.output(), new RegExp(KEY));
    }
  });

  test("setup anthropic: a key given for this process is written once it is saved", async () => {
    const { home, env } = bare();
    const c = await client(["-C", tmp()], env);
    const setup = { type: "setup", provider: "anthropic", model: "claude-a" };
    await c.ask({ ...setup, key: KEY, save: false });
    assert.equal(read(home, "credentials.json"), undefined);
    assert.equal((await c.ask({ ...setup, save: true })).type, "state");
    await c.close();
    assert.deepEqual(read(home, "credentials.json"), { ANTHROPIC_API_KEY: KEY });
    const next = await client(["-C", tmp()], env);
    assert.deepEqual([next.ready.provider, "needsSetup" in next.ready], ["anthropic", false]);
    await next.close();
    assert.doesNotMatch(c.output() + next.output(), new RegExp(KEY));
  });

  test("a default that cannot be saved is an error, for an official API too", async () => {
    const { home, env } = bare();
    fs.mkdirSync(path.join(home, "config.json")); // a folder: it can't be written
    const c = await client(["-C", tmp()], env);
    const { type, message } = await c.ask({ type: "setup", provider: "anthropic", key: KEY, model: "claude-a", save: true });
    assert.equal(type, "error");
    assert.match(message, /anthropic is in use, but not saved as the default: cannot save .*config\.json/);
    assert.equal((await c.ask({ type: "state" })).model, "claude-a");
    await c.close();
    assert.doesNotMatch(c.output(), new RegExp(KEY));
  });

  test("models: only the current provider, and one set up in this process, are waited for", async (t) => {
    const { home, env } = bare();
    const stub = await stubServer((req) => (req.url.startsWith("/v1/silent") ? new Promise(() => {}) : { body: { data: [{ id: "m1" }] } }));
    t.after(() => stub.close());
    const silent = { api: "chat", baseURL: `${stub.url}/silent` };
    fs.writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({ provider: "local", providers: { local: { api: "chat", baseURL: stub.url, model: "m1" }, silent } }),
    );
    const first = await client(["-C", tmp()], env);
    await first.ask({ type: "models" });
    await first.close();
    const c = await client(["-C", tmp()], env); // now with a cached list for local
    const asked = Date.now();
    assert.deepEqual(
      (await c.ask({ type: "models" })).models.map((m) => m.id),
      ["m1"],
    );
    assert.ok(Date.now() - asked < 10_000, "less than the 15 s that a list may take");
    await c.close();
  });

  test("a new default model does not write back an address that another pure has changed", async () => {
    const { home, env } = bare();
    const relay = (letter) => ({ api: "chat", baseURL: `https://${letter}.example/v1`, keyEnv: "RELAY_API_KEY", model: "m1" });
    const write = (letter, key) => {
      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ providers: { relay: relay(letter) } }));
      fs.writeFileSync(path.join(home, "credentials.json"), JSON.stringify({ RELAY_API_KEY: key }));
    };
    write("a", KEY);
    const c = await client(["-C", tmp()], env);
    write("b", "another-secret");
    assert.equal((await c.ask({ type: "setup", provider: "relay", model: "m2", save: true })).model, "m2");
    await c.close();
    assert.deepEqual(read(home, "config.json").providers.relay, { ...relay("b"), model: "m2" });
    assert.deepEqual(read(home, "credentials.json"), { RELAY_API_KEY: "another-secret" });
  });

  test("openai: a key goes to no address it was not given for, and null means the official API", async (t) => {
    const { home, env } = bare();
    const stub = await stubServer(() => ({ body: { data: [{ id: "gpt-x" }] } }));
    t.after(() => stub.close());
    const relay = { type: "setup", provider: "openai", key: KEY, baseURL: stub.url, model: "gpt-x", save: true };
    const first = await client(["-C", tmp()], env);
    const set = await first.ask(relay);
    assert.deepEqual([set.type, set.provider, set.model], ["state", "openai", "gpt-x"]);
    await first.close();
    assert.deepEqual(read(home, "credentials.json"), { OPENAI_API_KEY: KEY, OPENAI_BASE_URL: stub.url });

    const c = await client(["-C", tmp()], env);
    assert.deepEqual([c.ready.provider, c.ready.model], ["openai", "gpt-x"]);
    const official = { type: "setup", provider: "openai", key: "official-secret-987", model: "gpt-x", save: true };
    assert.match((await c.ask(official)).message, /openai has a base URL: .* "baseURL", or null for the official API/);
    assert.match((await c.ask({ ...official, key: undefined, baseURL: null })).message, /a new "baseURL" needs its "key"/);
    assert.match((await c.ask({ ...official, key: undefined, baseURL: "https://b.example/v1" })).message, /a new "baseURL" needs its "key"/);
    assert.deepEqual(read(home, "credentials.json"), { OPENAI_API_KEY: KEY, OPENAI_BASE_URL: stub.url }, "refused: nothing changed");
    assert.equal((await c.ask({ ...official, baseURL: null })).type, "state");
    assert.deepEqual((await c.ask({ type: "providers" })).providers[0], { name: "openai", configured: true, baseURLSet: false });
    await c.close();
    assert.deepEqual(read(home, "credentials.json"), { OPENAI_API_KEY: "official-secret-987" });
    assert.ok(!stub.requests.some((r) => r.headers.authorization?.includes("official")), "the relay never got the official key");
    for (const run of [first, c]) assert.doesNotMatch(run.output(), new RegExp(`${KEY}|official-secret`));
  });

  test("a setup that cannot be is refused with the reason, never the key, and changes nothing", async () => {
    const { home, env } = bare();
    const relay = { api: "chat", baseURL: "https://a.example/v1", keyEnv: "RELAY_API_KEY", model: "m" };
    const config = { providers: { relay, unset: { ...relay, keyEnv: "UNSET_API_KEY" } } };
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(config));
    const c = await client(["-C", tmp()], { ...env, RELAY_API_KEY: "from-the-shell" });
    const fresh = { provider: "mine", api: "chat", baseURL: "https://b.example/v1", model: "m" };
    for (const [msg, why] of [
      [{ provider: undefined }, /non-empty string "provider"/],
      [{ provider: "openai", save: "yes" }, /true or false as "save"/],
      [{ provider: "openai", key: 5 }, /string "key"/],
      [{ provider: "openai", key: `${KEY}\u0001` }, /characters that no API key has/],
      [{ provider: "openai", key: "" }, /openai needs a "key"/],
      [{ provider: "unset", key: "" }, /unset needs a "key"/],
      [{ provider: "openai", api: "chat" }, /openai has its own API/],
      [{ provider: "anthropic", baseURL: "https://b.example" }, /anthropic takes no "baseURL"/],
      [{ provider: "relay", baseURL: null }, /null is for openai/],
      [{ provider: "mine" }, /a new one needs "api" and "baseURL"/],
      [{ ...fresh, api: "soap" }, /"api" is one of chat, responses, anthropic/],
      [{ ...fresh, baseURL: "ftp://b.example" }, /http:\/\/ or https:\/\//],
      [{ ...fresh, baseURL: "https://[" }, /http:\/\/ or https:\/\//],
      [{ ...fresh, provider: "my relay" }, /letters, digits/],
      [{ ...fresh, provider: "OpenAI" }, /taken by a built-in provider/],
      [{ ...fresh, provider: "Relay" }, /"relay" exists/],
      [{ ...fresh, model: "a b" }, /no spaces/],
      [{ provider: "relay", api: "responses" }, /has another API/],
      [{ provider: "relay", key: undefined, baseURL: "https://b.example/v1" }, /a new "baseURL" needs its "key"/],
    ]) {
      const { type, message } = await c.ask({ type: "setup", key: KEY, save: true, ...msg });
      assert.equal(type, "error", JSON.stringify(msg));
      assert.match(message, why);
    }
    assert.equal((await c.ask({ type: "state" })).provider, null);
    await c.close();
    assert.doesNotMatch(c.output(), new RegExp(`${KEY}|from-the-shell|a\\.example`));
    assert.deepEqual([read(home, "config.json"), read(home, "credentials.json")], [config, undefined]);
  });

  test("a chosen provider without its key: it starts and says so, sends nothing elsewhere, and goes on after a setup", async () => {
    const stub = await stubServer(() => ({ status: 500, body: {} })); // where the keys that are set lead
    const corp = await stubServer(({ method }) =>
      method === "GET"
        ? { body: { data: [{ id: "m" }] } }
        : { sse: [{ choices: [{ index: 0, delta: { content: "from corp" }, finish_reason: "stop" }] }, "[DONE]"] },
    );
    const home = tmp();
    const cwd = tmp();
    const others = { ANTHROPIC_API_KEY: "made-up-a", ANTHROPIC_BASE_URL: stub.url, OPENAI_API_KEY: "made-up-o", OPENAI_BASE_URL: stub.url };
    const providers = { corp: { api: "chat", baseURL: corp.url, keyEnv: "CORP_API_KEY", model: "default" } };
    try {
      // A conversation that was held with Anthropic: it goes on with what is chosen now, never with a third.
      const before = await client(["-C", cwd, "--save"], { PURE_HOME: home });
      api.reply = () => ({ text: "from before" });
      await before.run("one");
      const id = before.ready.session;
      await before.close();

      fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ provider: "corp", model: "m", providers }));
      const c = await client(["-C", cwd, "--save"], { PURE_HOME: home, CORP_API_KEY: "", ...others });
      const problem = 'the saved provider "corp" can\'t be used: CORP_API_KEY is not set';
      assert.deepEqual([c.ready.needsSetup, c.ready.provider, c.ready.model, c.ready.problem], [true, null, null, problem]);
      assert.equal((await c.ask({ type: "open", id })).type, "opened");
      const state = await c.ask({ type: "state" });
      assert.deepEqual([state.provider, state.model, state.problem], [null, null, problem]);
      for (const msg of [{ type: "prompt", content: "hi" }, { type: "aside", content: "hi" }, { type: "name" }, { type: "compact" }])
        assert.equal((await c.ask(msg)).message, `no provider is set up: ${problem}`, msg.type);
      assert.match((await c.ask({ type: "set", model: "claude-a" })).message, /^no provider is in use: name it too/);
      assert.match((await c.ask({ type: "set", model: "corp/m" })).message, /the corp provider can.t be used: CORP_API_KEY is not set/);
      assert.equal((await c.ask({ type: "providers" })).providers.at(-1).configured, false);

      const set = await c.ask({ type: "setup", provider: "corp", key: KEY, save: true });
      assert.deepEqual([set.type, set.provider, set.model, "problem" in set], ["state", "corp", "m", false], "the model that was saved for it");
      assert.equal((await c.run("two")).result, "from corp");
      assert.match(JSON.stringify(corp.requests.at(-1).body.messages), /from before/);
      await c.close();
      assert.deepEqual(stub.requests, [], "nothing went to the providers that nobody chose");
      const next = await client(["-C", cwd], { PURE_HOME: home, ...others });
      assert.deepEqual([next.ready.provider, "problem" in next.ready], ["corp", false]);
      await next.close();
    } finally {
      await Promise.all([stub.close(), corp.close()]);
    }
  });

  test("a variable's provider without its key: another one can be chosen with set", async () => {
    const c = await client(["-C", tmp()], { PURE_PROVIDER: "openai", OPENAI_API_KEY: "" });
    assert.equal(c.ready.problem, "PURE_PROVIDER openai can't be used: OPENAI_API_KEY is not set");
    api.reply = () => ({ text: "hello" });
    const set = await c.ask({ type: "set", model: "anthropic/claude-a" });
    assert.deepEqual([set.provider, set.model, "problem" in set], ["anthropic", "claude-a", false]);
    assert.equal((await c.run("hi")).result, "hello");
    await c.close();
  });

  test("setup waits for the task to end; providers is answered during it", async () => {
    api.reply = toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "x" } });
    const c = await client(["-C", tmp()]);
    assert.equal("needsSetup" in c.ready, false);
    c.send({ type: "prompt", content: "go" });
    await c.event("approval_request");
    assert.equal((await c.ask({ type: "setup", provider: "openai", key: KEY, save: false })).message, "busy");
    assert.deepEqual((await c.ask({ type: "providers" })).providers[1], { name: "anthropic", configured: true, baseURLSet: true });
    c.send({ type: "approve", id: "t1", allow: false });
    await c.event("done");
    await c.close();
    assert.doesNotMatch(c.output(), new RegExp(KEY));
  });
});
