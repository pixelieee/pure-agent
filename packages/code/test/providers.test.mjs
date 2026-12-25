// Choosing a provider and model in the CLI, and runs through Chat Completions and Responses stubs. No network.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { stubServer } from "../../../test/helpers.mjs";
import { loadCredentials } from "../dist/config/credentials.js";
import { readConfig, userConfigFile } from "../dist/config/settings.js";
import { applyProviderSetup, applySessionModel } from "../dist/modes/interactive/index.js";
import { AgentSession } from "../dist/session/agent-session.js";
import { SessionStore } from "../dist/session/store.js";

// Children read settings from PURE_HOME: an empty one keeps the user's own config out of the tests.
process.env.PURE_HOME = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "pure-home-"));

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const cli = path.join(root, "packages/code/dist/main.js");
const { createProvider, endpointLabel, hasKey, providerNames, splitModel } = await import("@pure-agent/ai");
const { groupModels, modelLines, selectProvider, tokens } = await import("file:///" + path.join(root, "packages/code/dist/config/providers.js"));
const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-test-")));

describe("provider selection", () => {
  // A host's own key variable: pure reads OPENAI_* and the custom providers' keyEnv, nothing vendor-specific.
  const vendor = { DEEPSEEK_API_KEY: "k", DEEPSEEK_BASE_URL: "https://gw.example/v1" };
  const pick = (flags, env, anthropic = false) => {
    const s = selectProvider(flags, env, anthropic);
    return `${s.provider} ${s.model} (${s.why})`;
  };

  test("with no choice, credentials decide: Anthropic, then OpenAI, then the default", () => {
    assert.equal(pick({}, { ...vendor, OPENAI_API_KEY: "o" }, true), "anthropic claude-opus-5-5 (Anthropic credentials)");
    assert.equal(pick({}, { ...vendor, OPENAI_API_KEY: "o" }), "openai gpt-6.3-astra (OPENAI_API_KEY)");
    // A vendor's own key alone selects nothing special: it falls through to the default.
    assert.equal(pick({}, vendor), "anthropic claude-opus-5-5 (default)");
    assert.equal(pick({}, { OPENAI_API_KEY: "o" }), "openai gpt-6.3-astra (OPENAI_API_KEY)");
    assert.equal(pick({}, {}), "anthropic claude-opus-5-5 (default)");
  });

  test("flags beat the environment, and -m can carry the provider", () => {
    const env = { OPENAI_API_KEY: "o", OPENAI_BASE_URL: "https://gw.example/v1", PURE_PROVIDER: "openai-compatible", PURE_MODEL: "kimi-k3" };
    // An unprefixed PURE_MODEL is for the provider the environment picks (openai-compatible here), not for --provider openai.
    assert.equal(pick({ provider: "openai" }, env, true), "openai gpt-6.3-astra (--provider)");
    assert.equal(pick({ provider: "openai-compatible" }, env, true), "openai-compatible kimi-k3 (--provider)");
    assert.equal(pick({ provider: "openai" }, { OPENAI_API_KEY: "o", PURE_MODEL: "gpt-4.1" }), "openai gpt-4.1 (--provider)");
    assert.equal(pick({ model: "openai/gpt-6.2-sol" }, env, true), "openai gpt-6.2-sol (-m openai/…)");
    assert.equal(pick({}, env, true), "openai-compatible kimi-k3 (PURE_PROVIDER)");
    assert.equal(pick({}, { PURE_MODEL: "openai-compatible/glm-5.4" }, true), "openai-compatible glm-5.4 (PURE_MODEL openai-compatible/…)");
    // A PURE_MODEL for another provider doesn't leak into this one.
    assert.equal(pick({ provider: "openai" }, { PURE_MODEL: "openai-compatible/glm-5.4" }), "openai gpt-6.3-astra (--provider)");
    // Only a known provider name is a prefix: gateway ids keep their slashes.
    assert.equal(pick({ model: "openai-compatible/openrouter/glm-5.4" }, {}), "openai-compatible openrouter/glm-5.4 (-m openai-compatible/…)");
    assert.deepEqual(splitModel("openrouter/glm-5.4"), { model: "openrouter/glm-5.4" });
    assert.equal(pick({ model: "opus" }, {}, true), "anthropic opus (Anthropic credentials)");
  });

  test("unknown or conflicting providers, and missing settings, are errors", () => {
    assert.throws(() => selectProvider({ provider: "gemini" }, {}, false), /--provider must be one of anthropic, openai, openai-compatible \(/);
    assert.throws(() => selectProvider({}, { PURE_PROVIDER: "x" }, false), /PURE_PROVIDER must be one of/);
    assert.throws(() => selectProvider({ provider: "openai-compatible", model: "openai/x" }, {}, false), /name different providers/);
    assert.throws(() => createProvider("openai", {}), /needs OPENAI_API_KEY/);
    assert.throws(() => createProvider("openai-compatible", {}), /needs OPENAI_BASE_URL/);
    assert.equal(selectProvider({ provider: "openai-compatible" }, {}, false).model, undefined);
  });

  test("the endpoint is shown by variable name, never as the private URL", () => {
    assert.equal(endpointLabel("openai", { OPENAI_BASE_URL: "https://secret.example/v1" }), "$OPENAI_BASE_URL");
    assert.equal(endpointLabel("openai-compatible", { OPENAI_BASE_URL: "https://secret.example/v1" }), "$OPENAI_BASE_URL");
    assert.equal(endpointLabel("openai", {}), "api.openai.com");
  });

  test("model lists group by family with context window and efforts", () => {
    const models = [
      { id: "kimi-k3", provider: "openai-compatible", family: "kimi", contextWindow: 1048576, efforts: ["low", "high", "max"] },
      { id: "deepseek-v4-pro", provider: "openai-compatible", family: "deepseek", contextWindow: 1048576, efforts: ["low", "high", "max"] },
      { id: "openrouter/deepseek-v4.1-flash", provider: "openai-compatible", family: "deepseek", contextWindow: 262144 },
      { id: "MiniMax-M3", provider: "openai-compatible", family: "minimax", contextWindow: 1000000 },
    ];
    assert.deepEqual(
      groupModels(models).map((g) => [g.family, g.models.length]),
      [
        ["deepseek", 2],
        ["kimi", 1],
        ["minimax", 1],
      ],
    );
    assert.deepEqual(modelLines(models, "deepseek-v4-pro"), [
      "deepseek",
      "* deepseek-v4-pro                 1M context · effort low/high/max",
      "  openrouter/deepseek-v4.1-flash  256k context",
      "kimi",
      "  kimi-k3                         1M context · effort low/high/max",
      "minimax",
      "  MiniMax-M3                      1M context",
    ]);
    assert.equal(tokens(131072), "128k");
    // Families newest first where models are dated; models that don't reason say so.
    const openai = [
      { id: "gpt-4.1", provider: "openai", family: "gpt-4.1", reasoning: false, created: 1744316542 },
      { id: "o3", provider: "openai", family: "o3", reasoning: true, created: 1744761600 },
      { id: "gpt-6.2-astra", provider: "openai", family: "gpt-6.2", reasoning: true, created: 1793404800 },
    ];
    assert.deepEqual(modelLines(openai), ["gpt-6.2", "  gpt-6.2-astra", "o3", "  o3", "gpt-4.1", "  gpt-4.1        no reasoning"]);
  });
});

/** Run the CLI once with only these credentials (no Anthropic ones, no `ant` profile). */
function run(args, env) {
  const clean = {
    ANTHROPIC_API_KEY: "",
    ANTHROPIC_AUTH_TOKEN: "",
    ANTHROPIC_BASE_URL: "",
    ANTHROPIC_CONFIG_DIR: tmp(),
    ANTHROPIC_PROFILE: "",
    OPENAI_API_KEY: "",
    OPENAI_BASE_URL: "",
    PURE_PROVIDER: "",
    PURE_MODEL: "",
    NO_COLOR: "1",
  };
  const child = spawn(process.execPath, [cli, ...args], {
    windowsHide: true,
    env: { ...process.env, ...clean, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  return new Promise((resolve) =>
    child.on("close", (code) =>
      resolve({
        code,
        out,
        err,
        events: out
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l)),
      }),
    ),
  );
}

describe("custom providers", () => {
  const providers = {
    local: { api: "chat", baseURL: "http://127.0.0.1:11434/v1", model: "qwen3" },
    corp: { api: "responses", baseURL: "https://llm.example.test/v1", keyEnv: "CORP_KEY" },
    relay: { api: "anthropic", baseURL: "https://relay.example.test", keyEnv: "RELAY_KEY", model: "claude-x" },
  };

  test("are chosen by name, with their own default model", () => {
    assert.deepEqual(providerNames(providers), ["anthropic", "openai", "openai-compatible", "local", "corp", "relay"]);
    assert.deepEqual(selectProvider({ provider: "local" }, {}, false, providers), { provider: "local", model: "qwen3", why: "--provider" });
    assert.deepEqual(selectProvider({ model: "corp/gpt-z" }, {}, false, providers), { provider: "corp", model: "gpt-z", why: "-m corp/…" });
    assert.deepEqual(selectProvider({}, { PURE_PROVIDER: "relay" }, false, providers).model, "claude-x");
    assert.deepEqual(splitModel("local/qwen3", providers), { provider: "local", model: "qwen3" });
    assert.deepEqual(splitModel("local/qwen3"), { model: "local/qwen3" }, "unknown without the settings");
    assert.throws(() => selectProvider({ provider: "nope" }, {}, false, providers), /one of anthropic, .*local, corp, relay/);
    // Credentials alone never pick a custom provider.
    assert.equal(selectProvider({}, { CORP_KEY: "k" }, false, providers).provider, "anthropic");
  });

  test("speak the API they name, with the key from their variable; the endpoint is never shown", () => {
    assert.equal(createProvider("local", {}, providers).name, "local");
    assert.equal(createProvider("corp", { CORP_KEY: "k" }, providers).name, "corp");
    assert.equal(createProvider("relay", { RELAY_KEY: "k" }, providers).name, "anthropic");
    assert.throws(() => createProvider("corp", {}, providers), /the corp provider needs CORP_KEY/);
    assert.deepEqual(
      ["local", "corp"].map((n) => hasKey(n, {}, providers)),
      [true, false],
    );
    assert.equal(endpointLabel("corp", {}, providers), "providers.corp in config.json");
    assert.throws(() => createProvider("ghost", {}, providers), /unknown provider "ghost"/);
  });

  test("the CLI sends a custom chat provider's requests to its base URL with its key", async () => {
    const chunk = (d, extra = {}) => ({ id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: d, ...extra }] });
    const stub = await stubServer(() => ({ sse: [chunk({ content: "hello from local" }), chunk({}, { finish_reason: "stop" }), "[DONE]"] }));
    const home = tmp();
    fs.writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({ providers: { local: { api: "chat", baseURL: stub.url, keyEnv: "LOCAL_KEY", model: "qwen3" } } }),
    );
    try {
      const r = await run(["-j", "-C", tmp(), "-P", "local", "hi"], { PURE_HOME: home, LOCAL_KEY: "local-test", OPENAI_API_KEY: "openai-test" });
      assert.equal(r.code, 0, r.err);
      const [req] = stub.requests;
      assert.equal(req.url, "/v1/chat/completions");
      assert.equal(req.headers.authorization, "Bearer local-test");
      assert.equal(req.body.model, "qwen3");
      assert.equal(r.events.find((e) => e.event?.type === "done").event.result, "hello from local");
    } finally {
      await stub.close();
    }
  });

  test("editing a shared key isolates the worker's session from the saved provider and its peers (#228)", async () => {
    const stub = await stubServer(() => ({
      sse: [{ type: "response.completed", response: { id: "r", status: "completed", model: "m", output: [], usage: {} } }],
    }));
    try {
      const home = tmp();
      const config = path.join(home, "config.json");
      const credentials = path.join(home, "credentials.json");
      const spec = { api: "responses", baseURL: stub.url, keyEnv: "SHARED_KEY", model: "m" };
      const providers = { relay: spec, other: spec };
      const saved = JSON.stringify({ providers });
      const keys = JSON.stringify({ SHARED_KEY: "saved" });
      fs.writeFileSync(config, saved);
      fs.writeFileSync(credentials, keys);
      const env = { PURE_HOME: home, SHARED_KEY: "saved" };
      applyProviderSetup(
        { name: "relay", builtin: false, key: "temporary", save: false },
        { home, env, providers, useProvider: () => ({ lines: [], pick: false }) },
      );
      assert.equal(env.SHARED_KEY, "saved");
      for (const [name, expected] of [
        ["relay", "temporary"],
        ["other", "saved"],
      ]) {
        const result = await run(["-j", "--worker", "--no-session", "-C", tmp(), "-m", name + "/m", "hi"], {
          ...env,
          PURE_WORKER_PROVIDERS: JSON.stringify(providers),
        });
        assert.equal(result.code, 0, result.err);
        assert.equal(stub.requests.at(-1).headers.authorization, "Bearer " + expected);
      }
      applyProviderSetup(
        { name: "relay", api: "responses", baseURL: stub.url, save: false },
        { home, env, providers, useProvider: () => ({ lines: [], pick: true }) },
      );
      const keyless = await run(["-j", "--worker", "--no-session", "-C", tmp(), "-m", "relay/m", "hi"], {
        ...env,
        PURE_WORKER_PROVIDERS: JSON.stringify(providers),
      });
      assert.equal(keyless.code, 0, keyless.err);
      assert.equal(stub.requests.at(-1).headers.authorization, undefined);
      assert.equal(fs.readFileSync(config, "utf8"), saved);
      assert.equal(fs.readFileSync(credentials, "utf8"), keys);
    } finally {
      await stub.close();
    }
  });

  test("saving OpenAI keeps shared peers separate across reload and worker requests (#228)", async (t) => {
    const stub = await stubServer(() => ({
      sse: [{ type: "response.completed", response: { id: "r", status: "completed", model: "m", output: [], usage: {} } }],
    }));
    t.after(() => stub.close());
    const home = tmp();
    const config = userConfigFile(home);
    const spec = { api: "responses", baseURL: stub.url, keyEnv: "OPENAI_API_KEY", model: "m" };
    const saved = { "relay-a": spec, relay_a: { ...spec, keyEnv: "openai_api_key" } };
    fs.writeFileSync(config, JSON.stringify({ providers: saved }));
    fs.writeFileSync(path.join(home, "credentials.json"), JSON.stringify({ OPENAI_API_KEY: "original" }));
    const env = { PURE_HOME: home, OPENAI_BASE_URL: stub.url, RELAY_A_API_KEY: "occupied" };
    loadCredentials(home, env);
    const providers = { "relay-a": { ...spec, model: "session" }, local: { ...spec, keyEnv: "openai_api_key" } };
    applyProviderSetup(
      { name: "openai", builtin: true, key: "replacement", save: true },
      { home, env, providers, useProvider: () => ({ lines: [], pick: false }) },
    );

    const reloaded = readConfig(config).providers;
    const keys = {};
    loadCredentials(home, keys);
    assert.deepEqual(Object.keys(reloaded).sort(), ["relay-a", "relay_a"]);
    assert.equal(reloaded["relay-a"].model, "m");
    assert.equal(providers["relay-a"].model, "session");
    assert.equal(reloaded["relay-a"].keyEnv, providers["relay-a"].keyEnv);
    const names = [reloaded["relay-a"].keyEnv, reloaded.relay_a.keyEnv, providers.local.keyEnv];
    assert.equal(new Set([...names, "OPENAI_API_KEY", "RELAY_A_API_KEY"]).size, 5);
    for (const key of [providers.local.keyEnv, reloaded.relay_a.keyEnv]) {
      assert.equal(env[key], undefined);
      assert.equal(keys[key], undefined);
    }
    assert.equal(env[providers["relay-a"].keyEnv], "original");
    assert.equal(env.OPENAI_API_KEY, "replacement");
    assert.equal(keys.OPENAI_API_KEY, "replacement");
    assert.equal(keys[reloaded["relay-a"].keyEnv], "original");
    for (const name of ["openai", "relay-a", "local"]) {
      const count = stub.requests.length;
      const result = await run(["-j", "--worker", "--no-session", "-C", tmp(), "-m", name + "/m", "hi"], {
        [providers.local.keyEnv]: undefined,
        ...env,
        PURE_WORKER_PROVIDERS: JSON.stringify(providers),
      });
      if (name === "local") {
        assert.notEqual(result.code, 0);
        assert.ok(result.err.includes(providers.local.keyEnv));
        assert.equal(stub.requests.length, count);
        continue;
      }
      assert.equal(result.code, 0, result.err);
      assert.equal(stub.requests.at(-1).headers.authorization, name === "openai" ? "Bearer replacement" : "Bearer original");
    }
  });

  for (const lower of [undefined, "lower-secret"]) {
    test(`temporary then saved OpenAI edits respect an ${lower ? "explicit" : "unset"} lowercase key (#228)`, () => {
      const home = tmp();
      const config = userConfigFile(home);
      const upper = { api: "chat", baseURL: "https://relay.example/v1", keyEnv: "OPENAI_API_KEY" };
      const providers = { upper, lower: { ...upper, keyEnv: "openai_api_key" } };
      fs.writeFileSync(config, JSON.stringify({ providers }));
      fs.writeFileSync(path.join(home, "credentials.json"), JSON.stringify({ openai_api_key: lower }));
      const env = { OPENAI_API_KEY: "original" };
      loadCredentials(home, env, ["openai_api_key"]);
      const deps = { home, env, providers, useProvider: () => ({ lines: [], pick: false }) };
      applyProviderSetup({ name: "openai", builtin: true, key: "temporary", save: false }, deps);
      assert.equal(env[providers.upper.keyEnv], "original");
      assert.equal(env[providers.lower.keyEnv], lower);
      applyProviderSetup({ name: "openai", builtin: true, key: "replacement", save: true }, deps);
      const saved = readConfig(config).providers;
      const keys = {};
      loadCredentials(home, keys);
      assert.equal(keys[saved.upper.keyEnv], "original");
      assert.equal(keys[saved.lower.keyEnv], lower);
    });
  }

  test("saving only the OpenAI endpoint keeps a temporary key's model list off disk (#228)", async (t) => {
    const stub = await stubServer(() => ({ body: { data: [{ id: "gpt-private" }] } }));
    t.after(() => stub.close());
    const home = tmp();
    const modelCache = path.join(home, "models.json");
    const env = { OPENAI_BASE_URL: stub.url, OPENAI_API_KEY: "original" };
    const session = new AgentSession({
      agent: { cwd: home, tools: [] },
      provider: "openai",
      api: createProvider("openai", env),
      providerWhy: "test",
      model: "m",
      effort: "high",
      compat: false,
      env,
      store: new SessionStore(home, home),
      modelCache,
    });
    const flags = [];
    const setup = (fields) =>
      applyProviderSetup(
        { name: "openai", builtin: true, ...fields },
        {
          home,
          env,
          providers: session.providers,
          forgetModels(name, save) {
            flags.push(save);
            session.forgetModels(name, save);
          },
          useProvider() {
            session.switchModel("openai/m", true);
            return { lines: [], pick: false };
          },
        },
      );
    setup({ key: "temporary", save: false });
    setup({ baseURL: stub.url + "/other", save: true });
    assert.deepEqual(
      (await session.models()).map((m) => m.id),
      ["gpt-private"],
    );
    assert.equal(stub.requests[0].headers.authorization, "Bearer temporary");
    assert.equal(fs.existsSync(modelCache), false);
    assert.deepEqual(flags, [false, false]);
    setup({ key: "replacement", save: true });
    await session.models();
    assert.equal(flags.at(-1), true);
    assert.ok(fs.existsSync(modelCache));
  });

  test("saving a migrated peer's endpoint preserves its original key on reload (#228)", () => {
    const home = tmp();
    const config = userConfigFile(home);
    const providers = { relay: { api: "chat", baseURL: "https://relay.example/v1", keyEnv: "OPENAI_API_KEY" } };
    fs.writeFileSync(config, JSON.stringify({ providers }));
    const env = { OPENAI_API_KEY: "original" };
    const deps = { home, env, providers, useProvider: () => ({ lines: [], pick: false }) };
    applyProviderSetup({ name: "openai", builtin: true, key: "temporary", save: false }, deps);
    const { keyEnv } = providers.relay;
    assert.notEqual(keyEnv, "OPENAI_API_KEY");
    assert.equal(env[keyEnv], "original");
    const baseURL = "https://new.example/v1";
    applyProviderSetup({ name: "relay", builtin: false, baseURL, save: true }, deps);
    assert.deepEqual(readConfig(config).providers.relay, { api: "chat", baseURL, keyEnv });
    const keys = {};
    loadCredentials(home, keys);
    assert.deepEqual(keys, { [keyEnv]: "original" });
  });

  for (const source of ["disk", "environment", "unset"]) {
    test(`saving OpenAI after a temporary edit preserves shared keys from ${source} (#228)`, () => {
      const home = tmp();
      const spec = { api: "chat", baseURL: "https://relay.example/v1", keyEnv: "OPENAI_API_KEY" };
      const config = userConfigFile(home);
      const initial = JSON.stringify({ providers: { relay: spec, other: spec } });
      fs.writeFileSync(config, initial);
      const credentials = path.join(home, "credentials.json");
      const previous = source === "unset" ? undefined : "original";
      if (source === "disk") fs.writeFileSync(credentials, JSON.stringify({ OPENAI_API_KEY: previous }));
      const env = { OPENAI_API_KEY: previous };
      const providers = { relay: spec };
      const deps = { home, env, providers, useProvider: () => ({ lines: [], pick: false }) };
      applyProviderSetup({ name: "openai", builtin: true, key: "temporary", save: false }, deps);
      assert.equal(fs.readFileSync(config, "utf8"), initial);
      assert.equal(fs.existsSync(credentials), source === "disk");
      applyProviderSetup({ name: "openai", builtin: true, key: "replacement", save: true }, deps);
      const keys = {};
      loadCredentials(home, keys);
      for (const peer of Object.values(readConfig(config).providers)) assert.equal(keys[peer.keyEnv], previous);
      assert.equal(env[providers.relay.keyEnv], previous);
      assert.ok(!Object.values(keys).includes("temporary"));
    });
  }

  test("a new provider leaves case-insensitive environment names alone (#228)", () => {
    const env = { relay_api_key: "existing" };
    const providers = {};
    applyProviderSetup(
      { name: "relay", api: "chat", baseURL: "http://localhost", key: "temporary", save: false },
      { home: tmp(), env, providers, useProvider: () => ({ lines: [], pick: true }) },
    );
    assert.equal(providers.relay.keyEnv, "RELAY_2_API_KEY");
    assert.deepEqual(env, { relay_api_key: "existing", RELAY_2_API_KEY: "temporary" });
  });

  test("providerKeyEnv avoids built-in key collisions and non-letter starts (#228)", async () => {
    const { providerKeyEnv } = await import("file:///" + path.join(root, "packages/code/dist/modes/interactive/index.js"));
    assert.equal(providerKeyEnv("my-api"), "MY_API_KEY");
    assert.equal(providerKeyEnv("deepseek"), "DEEPSEEK_API_KEY");
    assert.equal(providerKeyEnv("OpenAI"), "OPENAI_2_API_KEY");
    assert.equal(providerKeyEnv("Anthropic"), "ANTHROPIC_2_API_KEY");
    assert.equal(providerKeyEnv("openai-api"), "OPENAI_API_API_KEY");
    assert.equal(providerKeyEnv("anthropic-api"), "ANTHROPIC_API_API_KEY");
    assert.equal(providerKeyEnv("openai-api-api", ["OPENAI_API_API_KEY"]), "OPENAI_API_API_API_KEY");
    assert.equal(providerKeyEnv("my", ["MY_API_KEY"]), "MY_2_API_KEY");
    assert.equal(providerKeyEnv("relay", ["relay_api_key"]), "RELAY_2_API_KEY");
    assert.equal(providerKeyEnv("_api"), "PROVIDER__API_API_KEY");
    assert.equal(providerKeyEnv("123"), "PROVIDER_123_API_KEY");
  });

  test("applyProviderSetup honors session-only without touching disk and isolates re-added providers (#228)", async () => {
    const home = tmp();
    const configPath = path.join(home, "config.json");
    const credPath = path.join(home, "credentials.json");
    const initial = {
      provider: "deepseek",
      model: "deepseek-chat",
      providers: {
        deepseek: { api: "chat", baseURL: "https://ds.example/v1", keyEnv: "DEEPSEEK_API_KEY", model: "deepseek-chat" },
      },
    };
    fs.writeFileSync(configPath, JSON.stringify(initial));

    const env = { DEEPSEEK_API_KEY: "ds-key", OPENAI_API_KEY: "real-openai" };
    const sessionProviders = structuredClone(initial.providers);
    const switched = [];
    const remembered = [];
    const useProvider = (name, save) => {
      switched.push([name, save]);
      if (save) remembered.push(name);
      return { lines: [`using ${name}`], pick: false };
    };

    // Session-only new provider: writes neither config.json nor credentials.json, and does not overwrite saved default.
    const r1 = applyProviderSetup(
      { name: "local", builtin: false, api: "chat", baseURL: "http://127.0.0.1:11434/v1", key: "sk-temp", model: "qwen3", save: false },
      { home, env, providers: sessionProviders, useProvider },
    );
    assert.equal(r1.pick, false);
    assert.deepEqual(switched.at(-1), ["local", false]);
    assert.deepEqual(remembered, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")), initial);
    assert.equal(fs.existsSync(credPath), false);

    // Re-adding an existing provider name via API format without a key must not inherit the old keyEnv.
    applyProviderSetup(
      { name: "deepseek", builtin: false, api: "chat", baseURL: "http://127.0.0.1:11434/v1", model: "qwen3", save: false },
      { home, env, providers: sessionProviders, useProvider },
    );
    assert.equal(sessionProviders.deepseek.keyEnv, undefined);

    // Adding OpenAI, openai-api, and openai-api-api must never overwrite OPENAI_API_KEY or each other's keys.
    applyProviderSetup(
      { name: "OpenAI", builtin: false, api: "responses", baseURL: "https://o1.example/v1", key: "sk-o1", model: "gpt-x", save: true },
      { home, env, providers: sessionProviders, useProvider },
    );
    applyProviderSetup(
      { name: "openai-api", builtin: false, api: "responses", baseURL: "https://o2.example/v1", key: "sk-o2", model: "gpt-x", save: true },
      { home, env, providers: sessionProviders, useProvider },
    );
    applyProviderSetup(
      { name: "openai-api-api", builtin: false, api: "responses", baseURL: "https://o3.example/v1", key: "sk-o3", model: "gpt-x", save: true },
      { home, env, providers: sessionProviders, useProvider },
    );
    assert.equal(env.OPENAI_API_KEY, "real-openai");
    assert.equal(sessionProviders.OpenAI.keyEnv, "OPENAI_2_API_KEY");
    assert.equal(sessionProviders["openai-api"].keyEnv, "OPENAI_API_API_KEY");
    assert.equal(sessionProviders["openai-api-api"].keyEnv, "OPENAI_API_API_API_KEY");
    const savedCreds = JSON.parse(fs.readFileSync(credPath, "utf8"));
    assert.equal(savedCreds.OPENAI_API_KEY, undefined);
    assert.equal(savedCreds.OPENAI_2_API_KEY, "sk-o1");
    assert.equal(savedCreds.OPENAI_API_API_KEY, "sk-o2");
    assert.equal(savedCreds.OPENAI_API_API_API_KEY, "sk-o3");
    assert.deepEqual(remembered, ["OpenAI", "openai-api", "openai-api-api"]);

    // applySessionModel switches model first, then applies effort even when effort was previously unset (first run), without touching config.json.
    const before = fs.readFileSync(configPath, "utf8");
    const calls = [];
    const fakeSession = {
      label: "openai/gpt-6.2-astra",
      model: "gpt-6.2-astra",
      effort: "high",
      effortOff: false,
      switchModel: (spec) => calls.push(["model", spec]),
      modelInfo: () => ({ efforts: ["low", "medium", "high", "xhigh"] }),
      setEffort: (lvl) => ((fakeSession.effort = lvl), calls.push(["effort", lvl]), lvl),
    };
    const lines = applySessionModel({ session: fakeSession }, "openai/gpt-6.2-astra", "xhigh");
    assert.deepEqual(calls, [
      ["model", "openai/gpt-6.2-astra"],
      ["effort", "xhigh"],
    ]);
    assert.match(lines.at(-1), /for this session only/);
    // When effortOff is true (Anthropic compat), effort is not applied.
    calls.length = 0;
    fakeSession.effortOff = true;
    applySessionModel({ session: fakeSession }, "anthropic/claude-opus-5-5", "low");
    assert.deepEqual(calls, [["model", "anthropic/claude-opus-5-5"]]);
    assert.equal(fs.readFileSync(configPath, "utf8"), before);
  });
});

describe("cli with other providers", () => {
  test("a saved key whose name the shell filter does not hide is not loaded at start (#228)", async () => {
    const stub = await stubServer(() => ({ status: 401, body: {} }));
    const home = tmp();
    const relay = { api: "chat", baseURL: stub.url, model: "m" };
    const providers = { hidden: { ...relay, keyEnv: "RELAY_API_KEY" }, seen: { ...relay, keyEnv: "RELAY_KEY" } };
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ providers }));
    fs.writeFileSync(path.join(home, "credentials.json"), JSON.stringify({ RELAY_API_KEY: "hidden-test", RELAY_KEY: "seen-test" }));
    try {
      const start = (name) => run(["-j", "-C", tmp(), "-P", name, "hi"], { PURE_HOME: home, RELAY_KEY: "" });
      const [seen] = await Promise.all([start("seen"), start("hidden")]);
      assert.match(seen.err, /the seen provider needs RELAY_KEY/);
      assert.deepEqual([...new Set(stub.requests.map((r) => r.headers.authorization))], ["Bearer hidden-test"]);
    } finally {
      await stub.close();
    }
  });

  test("-m openai-compatible/<id> sends a Chat Completions request to OPENAI_BASE_URL with OPENAI_API_KEY", async () => {
    const chunk = (d, extra = {}) => ({
      id: "c",
      object: "chat.completion.chunk",
      model: "deepseek-v4-pro-260731",
      choices: [{ index: 0, delta: d, ...extra }],
    });
    const stub = await stubServer(() => ({
      sse: [chunk({ reasoning_content: "ok" }), chunk({ content: "hello from the host" }), chunk({}, { finish_reason: "stop" }), "[DONE]"],
    }));
    try {
      const env = { OPENAI_API_KEY: "compat-test", OPENAI_BASE_URL: stub.url };
      const r = await run(["-j", "-C", tmp(), "-m", "openai-compatible/deepseek-v4-pro", "hi"], env);
      assert.equal(r.code, 0, r.err);
      const [req] = stub.requests;
      assert.equal(req.url, "/v1/chat/completions");
      assert.equal(req.headers.authorization, "Bearer compat-test");
      assert.equal(req.body.model, "deepseek-v4-pro");
      assert.equal(r.events.find((e) => e.event?.type === "done").event.result, "hello from the host");
    } finally {
      await stub.close();
    }
  });

  test("-m openai/<id> picks OpenAI's Responses API", async () => {
    const done = {
      type: "response.completed",
      response: { id: "r", status: "completed", model: "gpt-x", output: [], usage: { input_tokens: 3, output_tokens: 2 } },
    };
    const stub = await stubServer(() => ({ sse: [{ type: "response.output_text.delta", output_index: 0, delta: "hello from openai" }, done] }));
    try {
      // Anthropic credentials would pick Anthropic; the prefix on -m wins.
      const env = { ANTHROPIC_API_KEY: "a", ANTHROPIC_BASE_URL: "http://127.0.0.1:9", OPENAI_API_KEY: "openai-test", OPENAI_BASE_URL: stub.url };
      const r = await run(["-j", "-C", tmp(), "-m", "openai/gpt-x", "hi"], env);
      assert.equal(r.code, 0, r.err);
      assert.equal(stub.requests[0].url, "/v1/responses");
      assert.equal(stub.requests[0].body.model, "gpt-x");
      assert.equal(r.events.find((e) => e.event?.type === "done").event.result, "hello from openai");
    } finally {
      await stub.close();
    }
  });

  test("--effort reaches OpenAI as reasoning.effort, fitted to the model's levels", async () => {
    const done = {
      type: "response.completed",
      response: { id: "r", status: "completed", model: "gpt-5.5", output: [], usage: { input_tokens: 3, output_tokens: 2 } },
    };
    const stub = await stubServer(() => ({ sse: [{ type: "response.output_text.delta", output_index: 0, delta: "ok" }, done] }));
    try {
      const env = { OPENAI_API_KEY: "openai-test", OPENAI_BASE_URL: stub.url };
      for (const [model, effort] of [
        ["gpt-5.5", "max"],
        ["gpt-5", "minimal"],
        ["gpt-6.2-astra", "xhigh"],
      ]) {
        const r = await run(["-j", "-C", tmp(), "-m", `openai/${model}`, "-e", effort, "hi"], env);
        assert.equal(r.code, 0, r.err);
      }
      assert.deepEqual(
        stub.requests.filter((q) => q.url === "/v1/responses").map((q) => q.body.reasoning.effort),
        ["xhigh", "minimal", "xhigh"],
      );
    } finally {
      await stub.close();
    }
  });

  test("a conversation too long for the model says so plainly", async () => {
    const tooLong = {
      error: {
        message: "Your input exceeds the context window of this model. Please adjust your input and try again.",
        type: "invalid_request_error",
        param: "input",
        code: "context_length_exceeded",
      },
    };
    const stub = await stubServer(() => ({ status: 400, body: tooLong }));
    try {
      const r = await run(["-j", "-C", tmp(), "--provider", "openai", "hi"], { OPENAI_API_KEY: "o", OPENAI_BASE_URL: stub.url });
      assert.equal(r.code, 1);
      // No slash-command hint outside the interactive prompt.
      assert.match(
        r.events.find((e) => e.type === "error").message,
        /^the conversation no longer fits gpt-6\.3-astra's context window \(openai: 400 Your input exceeds/,
      );
    } finally {
      await stub.close();
    }
  });

  test("an API error names the provider and the variable to check, not the URL", async () => {
    const stub = await stubServer(() => ({ status: 401, body: "Consumer authentication failed.", headers: { "content-type": "text/plain" } }));
    const home = tmp();
    fs.writeFileSync(
      path.join(home, "config.json"),
      JSON.stringify({ providers: { compat: { api: "chat", baseURL: stub.url, keyEnv: "COMPAT_KEY", model: "m" } } }),
    );
    try {
      // A custom provider names its own key variable.
      let r = await run(["-j", "-C", tmp(), "--provider", "compat", "hi"], { PURE_HOME: home, COMPAT_KEY: "bad" });
      assert.equal(r.code, 1);
      assert.equal(r.events.find((e) => e.type === "error").message, "compat: 401 Consumer authentication failed. — check COMPAT_KEY");
      // The generic host names OPENAI_API_KEY.
      r = await run(["-j", "-C", tmp(), "-m", "openai-compatible/m", "hi"], { OPENAI_API_KEY: "bad", OPENAI_BASE_URL: stub.url });
      assert.equal(r.code, 1);
      assert.equal(r.events.find((e) => e.type === "error").message, "openai-compatible: 401 Consumer authentication failed. — check OPENAI_API_KEY");
      assert.ok(
        r.events.every((e) => !JSON.stringify(e).includes(stub.url)),
        "no URL",
      );
    } finally {
      await stub.close();
    }
  });
});
