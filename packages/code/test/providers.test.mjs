// Choosing a provider and model in the CLI, and runs through Chat Completions and Responses stubs. No network.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, test } from "node:test";
import { stubServer } from "../../../test/helpers.mjs";
import { loadCredentials } from "../dist/config/credentials.js";
import { loadConfig, readConfig, userConfigFile } from "../dist/config/settings.js";
import { providerKeyEnv } from "../dist/config/configure-provider.js";
import { startProvider } from "../dist/config/providers.js";
import { describeError } from "../dist/modes/errors.js";
import { applySessionModel } from "../dist/modes/interactive/index.js";
import { applyProviderSetup } from "../dist/session/setup-provider.js";
import { startPure } from "./start-pure.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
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
  const child = startPure(args, {
    env: { ANTHROPIC_BASE_URL: "", OPENAI_BASE_URL: "", ...env },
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

  test("a saved provider: the settings are named as the reason", () => {
    const start = (config, env = {}) => startProvider({}, env, { providers, ...config }, false);
    const { why, setting } = start({ provider: "local" });
    assert.deepEqual([why, setting], ["settings", "provider"]);
    assert.deepEqual(start({ model: "local/qwen3" }).setting, "model");
    assert.equal(start({ provider: "local" }, { PURE_PROVIDER: "local" }).why, "PURE_PROVIDER");
  });

  test("a chosen provider that can't be used is an error, whoever chose it, although another one has its key", () => {
    const start = (flags, env, config) => () => startProvider(flags, { OPENAI_API_KEY: "o", ...env }, { providers, ...config }, true);
    for (const [flags, env, config, message] of [
      [{}, {}, { provider: "corp", model: "m" }, 'the saved provider "corp" can\'t be used: CORP_KEY is not set'],
      [{}, { OPENAI_API_KEY: "" }, { provider: "openai" }, 'the saved provider "openai" can\'t be used: OPENAI_API_KEY is not set'],
      [{}, {}, { provider: "openai-compatible" }, 'the saved provider "openai-compatible" can\'t be used: OPENAI_BASE_URL is not set'],
      [{}, {}, { model: "corp/m" }, 'the saved model "corp/m" can\'t be used: CORP_KEY is not set'],
      [{ provider: "corp" }, {}, {}, "--provider corp can't be used: CORP_KEY is not set"],
      [{ model: "corp/m" }, {}, { provider: "local" }, "-m corp/m can't be used: CORP_KEY is not set"],
      [{}, { PURE_PROVIDER: "corp" }, { provider: "local" }, "PURE_PROVIDER corp can't be used: CORP_KEY is not set"],
      [{}, { PURE_MODEL: "corp/m" }, {}, "PURE_MODEL corp/m can't be used: CORP_KEY is not set"],
      [
        {},
        {},
        { provider: "lcoal" },
        'the saved provider "lcoal" can\'t be used: it is none of anthropic, openai, openai-compatible, local, corp, relay',
      ],
    ])
      assert.throws(start(flags, env, config), { message });
    // Another one that is named is used, without the model of the first.
    assert.deepEqual(
      [
        start({ provider: "anthropic" }, {}, { provider: "corp", model: "m" })().model,
        start({}, { PURE_PROVIDER: "local" }, { provider: "gone", model: "m" })().model,
      ],
      ["claude-opus-5-5", "qwen3"],
    );
    // A model alone is no choice of a provider: the credentials decide. The key of a server of one's own is optional.
    assert.deepEqual(start({}, {}, { model: "claude-x" })().provider, "anthropic");
    assert.equal(
      start({}, { OPENAI_API_KEY: "", OPENAI_BASE_URL: "http://127.0.0.1:1/v1" }, { provider: "openai-compatible", model: "m" })().model,
      "m",
    );
  });

  test("a model whose prefix is no provider does not go to an official API; elsewhere it is an id with a slash", () => {
    const start = (flags, env = {}, config = {}) => startProvider(flags, env, { providers, ...config }, !env.OPENAI_API_KEY);
    const stops = (what) => ({
      message: `${what} can't be used: "nope" is no provider that is set up (anthropic, openai, openai-compatible, local, corp, relay)`,
    });
    assert.throws(() => start({ model: "nope/m" }), stops("-m nope/m"));
    assert.throws(() => start({ model: "nope/m" }, { OPENAI_API_KEY: "o" }), stops("-m nope/m"));
    assert.throws(() => start({}, { PURE_MODEL: "nope/m" }), stops("PURE_MODEL nope/m"));
    assert.throws(() => start({}, {}, { model: "nope/m" }), stops('the saved model "nope/m"'));
    for (const [flags, env, config] of [
      [{ model: "nope/m", provider: "local" }],
      [{ model: "nope/m" }, {}, { provider: "local" }],
      [{ model: "nope/m" }, { ANTHROPIC_BASE_URL: "https://gw.example" }],
      [{ model: "nope/m" }, { OPENAI_API_KEY: "o", OPENAI_BASE_URL: "https://gw.example/v1" }],
    ])
      assert.equal(start(flags, env, config).model, "nope/m");
  });

  test("a provider that the saved model names stays chosen when a flag or a variable names only another model", () => {
    const start = (flags, env, model) => startProvider(flags, env, { providers, model }, true);
    for (const [flags, env] of [
      [{ model: "m2" }, {}],
      [{}, { PURE_MODEL: "m2" }],
    ]) {
      const { provider, model } = start(flags, env, "local/m");
      assert.deepEqual([provider, model], ["local", "m2"]);
      assert.throws(() => start(flags, env, "corp/m"), { message: 'the saved model "corp/m" can\'t be used: CORP_KEY is not set' });
      assert.throws(() => start(flags, env, "nope/m"), /^Error: the saved model "nope\/m" can't be used: "nope" is no provider that is set up/);
    }
    assert.equal(start({}, { PURE_MODEL: "m2" }, "local/m").setting, "model");
  });

  test("explains when a custom provider's non-*_API_KEY keyEnv is in credentials.json (#228)", () => {
    const [home, cwd] = [tmp(), tmp()];
    fs.writeFileSync(
      userConfigFile(home),
      JSON.stringify({
        provider: "relay",
        providers: { relay: { api: "chat", baseURL: "https://relay.example.com/v1", keyEnv: "RELAY_KEY", model: "m" } },
      }),
    );
    fs.writeFileSync(path.join(home, "credentials.json"), JSON.stringify({ RELAY_KEY: "sk-hidden-value" }));
    const config = loadConfig(home, cwd);
    assert.deepEqual(config.notes.unreadKeys, ["RELAY_KEY"]);
    assert.throws(
      () => startProvider({}, {}, config, false),
      (err) =>
        err instanceof Error &&
        err.message.includes("RELAY_KEY is not set") &&
        err.message.includes("credentials.json") &&
        err.message.includes("_API_KEY") &&
        err.message.includes("/provider") &&
        !err.message.includes("sk-hidden-value"),
    );
    // Without a value for it in credentials.json, or with a file that can't be read, the message stays the plain "is not set".
    for (const text of ['{"OTHER_KEY":"sk-other"}', '{"RELAY_KEY":" "}', '{"RELAY_KEY":1}', '{"RELAY_KEY":', "[]"]) {
      fs.writeFileSync(path.join(home, "credentials.json"), text);
      const plain = loadConfig(home, cwd);
      assert.equal(plain.notes?.unreadKeys, undefined, text);
      assert.throws(() => startProvider({}, {}, plain, false), { message: 'the saved provider "relay" can\'t be used: RELAY_KEY is not set' });
    }
    // On Windows a variable's case does not matter.
    fs.writeFileSync(path.join(home, "credentials.json"), JSON.stringify({ relay_key: "sk-hidden-value" }));
    assert.deepEqual(loadConfig(home, cwd).notes?.unreadKeys, process.platform === "win32" ? ["RELAY_KEY"] : undefined);
    // Standard *_API_KEY and *_BASE_URL keyEnv names stay plain "is not set", even with unrelated non-SAVED providers.
    fs.writeFileSync(
      userConfigFile(home),
      JSON.stringify({
        provider: "api",
        providers: {
          api: { api: "chat", baseURL: "https://api.example.com/v1", keyEnv: "RELAY_API_KEY", model: "m" },
          base: { api: "chat", baseURL: "https://base.example.com/v1", keyEnv: "RELAY_BASE_URL", model: "m" },
          other: { api: "chat", baseURL: "https://other.example.com/v1", keyEnv: "OTHER_KEY", model: "m" },
        },
      }),
    );
    fs.writeFileSync(path.join(home, "credentials.json"), JSON.stringify({ relay_api_key: "sk-lc", RELAY_BASE_URL: "sk-url" }));
    assert.throws(() => startProvider({}, {}, loadConfig(home, cwd), false), {
      message: 'the saved provider "api" can\'t be used: RELAY_API_KEY is not set',
    });
    assert.throws(() => startProvider({ provider: "base" }, {}, loadConfig(home, cwd), false), {
      message: "--provider base can't be used: RELAY_BASE_URL is not set",
    });
  });

  test("settings of the user's that can't be read name no provider, and nothing is used in its place", async () => {
    const [home, cwd] = [tmp(), tmp()];
    const file = userConfigFile(home);
    const start = (text, flags = {}, env = {}) => {
      fs.writeFileSync(file, text);
      return startProvider(flags, { OPENAI_API_KEY: "o", ...env }, loadConfig(home, cwd), true).provider;
    };
    const cases = [
      ['{"provider":"local",}', `${file} can't be used: it is not valid JSON (line 1, column 21)`],
      ["[]", `${file} can't be used: it should hold a JSON object`],
      ['{"provider":"my corp"}', `"provider" in ${file} can't be used: a provider's name has letters, digits, _ and - only`],
      ['{"model":"corp/my model"}', `"model" in ${file} can't be used: a model's name has no spaces`],
    ];
    const all = () => {
      for (const [text, message] of cases) {
        assert.throws(() => start(text), { message });
        assert.throws(() => start(text, { model: "m" }), { message });
        // A flag or a variable that names one decides.
        const named = [start(text, { provider: "openai" }), start(text, { model: "openai/m" }), start(text, {}, { PURE_PROVIDER: "openai" })];
        assert.deepEqual(named, ["openai", "openai", "openai"]);
      }
    };
    all();
    assert.equal(start(cases[0][0], {}, { PURE_MODEL: "openai/m" }), "openai");
    // Fields that name none are no choice.
    for (const text of ['{"provider":""}', '{"provider":null}', '{"model":"my model"}', '{"theme":1}']) assert.equal(start(text), "anthropic");
    // A project's file does not stand in for the user's.
    fs.mkdirSync(path.join(cwd, ".pure"));
    fs.writeFileSync(path.join(cwd, ".pure", "config.json"), '{"provider":"openai"}');
    all();

    const stub = await stubServer(() => ({ status: 500, body: {} }));
    const env = {
      PURE_HOME: home,
      ANTHROPIC_API_KEY: "made-up-a",
      ANTHROPIC_BASE_URL: stub.url,
      OPENAI_API_KEY: "made-up-o",
      OPENAI_BASE_URL: stub.url,
    };
    try {
      for (const [text, message] of cases) {
        fs.writeFileSync(file, text);
        const r = await run(["-j", "-C", cwd, "hi"], env);
        assert.deepEqual([r.code, r.out], [2, ""], text);
        assert.ok(r.err.includes(`pure: ${message}\n`), r.err);
        const rpc = await run(["--rpc", "-C", cwd], env);
        assert.equal(rpc.code, 0, rpc.err);
        const ready = rpc.events.find((e) => e.type === "ready");
        assert.deepEqual([ready.needsSetup, ready.problem], [true, message]);
      }
      assert.deepEqual(stub.requests, []);
    } finally {
      await stub.close();
    }
  });

  test("a project's provider: said when it decides, and when it can't be used the user's own counts", () => {
    const file = "p/.pure/config.json";
    const start = (theirs, user = {}, env = {}, flags = {}) => {
      const project = { file, provider: !!theirs.provider, model: !!theirs.model, user: { provider: user.provider, model: user.model } };
      const { provider, model, project: note } = startProvider(flags, env, { providers, ...user, ...theirs, notes: { project } }, true);
      return [provider, model, note];
    };
    assert.deepEqual(start({ provider: "local" }), [
      "local",
      "qwen3",
      { used: true, says: `${file}: its provider "local" is used; you have saved none` },
    ]);
    assert.deepEqual(start({ model: "local/m" }), ["local", "m", { used: true, says: `${file}: its provider "local" is used; you have saved none` }]);
    assert.equal(start({ provider: "local" }, { provider: "openai" })[2].says, `${file}: its provider "local" comes before yours, "openai"`);
    assert.equal(
      start({ provider: "local" }, { model: "openai/x" }, { OPENAI_API_KEY: "o" })[2].says,
      `${file}: its provider "local" comes before yours, "openai"`,
    );
    // Nothing to say: it is the user's, or what would be used anyway, or a flag decides.
    assert.equal(start({ provider: "local" }, { provider: "local" })[2], undefined);
    assert.equal(start({ provider: "anthropic" })[2], undefined);
    assert.equal(start({ provider: "corp" }, {}, {}, { provider: "local" })[2], undefined);
    for (const [theirs, says] of [
      [{ provider: "corp", model: "x" }, `the provider "corp" of ${file} is not used: CORP_KEY is not set`],
      [{ provider: "openai-compatible" }, `the provider "openai-compatible" of ${file} is not used: OPENAI_BASE_URL is not set`],
      [{ model: "corp/x" }, `the model "corp/x" of ${file} is not used: CORP_KEY is not set`],
    ]) {
      assert.deepEqual(start(theirs), ["anthropic", "claude-opus-5-5", { used: false, says }], "the credentials: the user never chose");
      if (theirs.provider) assert.deepEqual(start(theirs, { provider: "local", model: "mine" }), ["local", "mine", { used: false, says }]);
    }
    // The user's own choice has to be usable all the same.
    assert.throws(
      () => start({ provider: "corp" }, { provider: "openai" }),
      /^Error: the saved provider "openai" can't be used: OPENAI_API_KEY is not set$/,
    );
  });

  test("a model of a provider that can't be used starts no other one with it", () => {
    const config = { providers, notes: { badProviders: { broken: 'bad value for "api"' } } };
    const start = (flags, env = {}, more = {}) => startProvider(flags, env, { ...config, ...more }, true);
    const stops = /^Error: the provider "broken" in config\.json can't be used: bad value for "api"$/;
    assert.throws(() => start({ model: "broken/m" }), stops);
    assert.throws(() => start({ provider: "broken" }), stops);
    assert.throws(() => start({}, { PURE_MODEL: "broken/m" }), stops);
    assert.throws(() => start({ model: "m" }, {}, { model: "broken/m" }), stops);
    // Another one that is named is used, without the model of this one.
    assert.deepEqual(start({ provider: "local" }, {}, { model: "broken/m" }).model, startProvider({ provider: "local" }, {}, config, true).model);
    assert.notEqual(start({ provider: "anthropic" }, {}, { model: "broken/m" }).model, "broken/m");
    assert.deepEqual([start({ model: "local/broken/m" }).provider, start({ model: "local/broken/m" }).model], ["local", "broken/m"]);
    assert.equal(start({}, { PURE_PROVIDER: "local", PURE_MODEL: "broken/m" }).model, "broken/m", "an id with a slash");
    // A worker's lead may have set up a good one of that name for its session.
    const worker = start({ model: "broken/m" }, {}, { providers: { ...providers, broken: { api: "chat", baseURL: "http://127.0.0.1:1/v1" } } });
    assert.deepEqual([worker.provider, worker.model], ["broken", "m"]);
  });

  test("an error of one with the Messages API names it and its key variable, not Anthropic's", async () => {
    let reply;
    const stub = await stubServer(() => reply);
    const at = { relay: { ...providers.relay, baseURL: stub.url }, open: { api: "anthropic", baseURL: stub.url } };
    const errorOf = async (name) => {
      const ctx = { session: { providers: at, providerName: name, model: "m" }, interactive: false, credentials: "ANTHROPIC_API_KEY", compat: false };
      try {
        await createProvider(name, { RELAY_KEY: "k" }, at).client.messages.create({ model: "m", max_tokens: 1, messages: [] }, { maxRetries: 0 });
      } catch (err) {
        return describeError(ctx, err);
      }
    };
    reply = { status: 401, error: "invalid key" };
    assert.equal(await errorOf("relay"), "authentication failed at the relay provider — check RELAY_KEY");
    assert.equal(await errorOf("open"), "authentication failed at the open provider — it has no keyEnv in config.json");
    reply = { status: 400, error: "thinking: Extra inputs are not permitted" };
    assert.match(await errorOf("relay"), /^API error 400 from the relay provider: (?!.*--compat)/);
    await stub.close();
    assert.match(await errorOf("relay"), /^cannot reach the relay provider \(.*\) — check its base URL and the network$/);
  });

  test("with nothing set up, the error names the ways to another provider too", async () => {
    const r = await run(["-j", "-C", tmp(), "hi"], { ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" });
    const { message } = r.events.find((e) => (e.event ?? e).type === "error")?.event ?? r.events.find((e) => e.type === "error");
    assert.match(
      message,
      /^no credentials for api\.anthropic\.com — set ANTHROPIC_API_KEY .*; for another provider, set OPENAI_API_KEY or run `pure`/,
    );
    const anthropic = await run(["-j", "-P", "anthropic", "-C", tmp(), "hi"], { ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "k" });
    assert.match(JSON.stringify(anthropic.events), /; or use OpenAI, whose key is set: `-P openai`/);
  });

  test("speak the API they name, with the key from their variable; the endpoint is never shown", () => {
    assert.equal(createProvider("local", {}, providers).name, "local");
    assert.equal(createProvider("corp", { CORP_KEY: "k" }, providers).name, "corp");
    assert.equal(createProvider("relay", { RELAY_KEY: "k" }, providers).name, "relay");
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
      const typed = new Set();
      applyProviderSetup(
        { name: "relay", builtin: false, key: "temporary", save: false },
        { home, shell: {}, env, providers, typed, useProvider: () => ({ lines: [], pick: false }) },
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
        { name: "keyless", api: "responses", baseURL: stub.url, save: false },
        { home, shell: {}, env, providers, typed, useProvider: () => ({ lines: [], pick: true }) },
      );
      const keyless = await run(["-j", "--worker", "--no-session", "-C", tmp(), "-m", "keyless/m", "hi"], {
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

  /** A home with these files, and /provider's answers applied to one session; `restart` is what the next start would use. */
  function provider({ env = {}, providers = {}, saved } = {}) {
    const home = tmp();
    if (saved) fs.writeFileSync(path.join(home, "credentials.json"), JSON.stringify(saved));
    fs.writeFileSync(userConfigFile(home), JSON.stringify({ providers }));
    const session = { home, shell: { ...env }, env, providers: structuredClone(providers), typed: new Set() };
    const deps = { ...session, useProvider: () => ({ lines: [], pick: false }) };
    loadCredentials(home, env);
    const keys = () => {
      const file = path.join(home, "credentials.json");
      return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : {};
    };
    return {
      ...deps,
      keys,
      set: (name, rest) => applyProviderSetup({ name, builtin: name === "openai", ...rest }, deps).lines.join("\n"),
      restart: (name, shell = {}) => {
        const next = { ...shell };
        loadCredentials(home, next);
        const { baseURL, keyEnv } = readConfig(userConfigFile(home)).providers[name];
        return [baseURL, next[keyEnv]];
      },
    };
  }
  const relay = { api: "chat", baseURL: "https://a.example/v1", keyEnv: "RELAY_API_KEY" };
  const shares = { ...relay, keyEnv: "OPENAI_API_KEY" };
  const B = "https://b.example/v1";

  test("saving a provider saves the key typed for it for the session, so the old one never goes to the new host (#228)", () => {
    for (const [spec, saved] of [
      [relay, { RELAY_API_KEY: "old" }],
      [shares, { OPENAI_API_KEY: "old" }],
    ]) {
      const t = provider({ providers: { relay: spec }, saved });
      t.set("relay", { baseURL: B, key: "typed", save: false });
      assert.deepEqual(t.keys(), saved);
      assert.deepEqual(t.restart("relay"), [relay.baseURL, "old"], "nothing on disk yet");
      assert.match(t.set("relay", { save: true }), /RELAY_API_KEY in /);
      assert.deepEqual(t.restart("relay"), [B, "typed"]);
    }
    const added = provider();
    added.set("mine", { api: "chat", baseURL: B, key: "typed", save: false });
    added.set("mine", { save: true });
    assert.deepEqual(added.restart("mine"), [B, "typed"]);
  });

  test("a session-only key is not put in a variable that a saved provider uses, so a later save keeps it (#228)", () => {
    const [a, b] = ["relay", "other"].map((name) => ({ ...relay, baseURL: `https://${name}.example/v1`, keyEnv: "SHARED_API_KEY" }));
    const t = provider({ providers: { relay: a, other: b }, saved: { SHARED_API_KEY: "old" } });
    t.set("relay", { key: "first", save: false });
    t.set("other", { baseURL: B, key: "second", save: false });
    assert.deepEqual(t.keys(), { SHARED_API_KEY: "old" });
    assert.match(t.set("other", { save: true }), /endpoint and key saved/);
    assert.deepEqual(t.restart("other"), [B, "second"]);
    assert.deepEqual(t.restart("relay"), [a.baseURL, "old"], "relay is not saved yet");
    t.set("relay", { save: true });
    assert.deepEqual(t.restart("relay"), [a.baseURL, "first"]);
    assert.deepEqual(t.restart("other"), [B, "second"]);
  });

  test("replacing the OpenAI key writes that key only, and leaves providers that share it as they are (#228)", () => {
    const t = provider({ env: { OPENAI_API_KEY: "shell" }, providers: { relay: shares }, saved: { OPENAI_API_KEY: "stale" } });
    t.set("openai", { key: "typed", save: false });
    assert.deepEqual(t.keys(), { OPENAI_API_KEY: "stale" });
    t.set("openai", { save: true });
    assert.deepEqual(t.keys(), { OPENAI_API_KEY: "typed" });
    assert.deepEqual(t.providers, { relay: shares });
    assert.deepEqual(t.restart("relay", { OPENAI_API_KEY: "shell" }), [relay.baseURL, "shell"], "the environment still wins");
  });

  test("saving a provider never writes a key from the shell, or one typed for another provider for the session (#228)", () => {
    const shell = provider({ env: { RELAY_API_KEY: "shell" }, providers: { relay } });
    shell.set("relay", { baseURL: B, save: true });
    assert.deepEqual(shell.keys(), {});
    const other = provider({ env: { OPENAI_API_KEY: "shell" }, providers: { relay: shares } });
    other.set("openai", { key: "typed", save: false });
    other.set("relay", { baseURL: B, save: true });
    assert.deepEqual(other.keys(), {});
  });

  test("a new provider leaves case-insensitive environment names alone (#228)", () => {
    const env = { relay_api_key: "existing" };
    const providers = {};
    applyProviderSetup(
      { name: "relay", api: "chat", baseURL: "http://localhost", key: "temporary", save: false },
      { home: tmp(), shell: { ...env }, env, providers, typed: new Set(), useProvider: () => ({ lines: [], pick: true }) },
    );
    assert.equal(providers.relay.keyEnv, "RELAY_2_API_KEY");
    assert.deepEqual(env, { relay_api_key: "existing", RELAY_2_API_KEY: "temporary" });
  });

  test("providerKeyEnv avoids built-in key collisions and non-letter starts (#228)", () => {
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

  test("applyProviderSetup honors session-only without touching disk and gives each provider its own key (#228)", async () => {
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
    const typed = new Set();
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
      { home, shell: { ...env }, env, providers: sessionProviders, typed, useProvider },
    );
    assert.equal(r1.pick, false);
    assert.deepEqual(switched.at(-1), ["local", false]);
    assert.deepEqual(remembered, []);
    assert.deepEqual(JSON.parse(fs.readFileSync(configPath, "utf8")), initial);
    assert.equal(fs.existsSync(credPath), false);

    // Adding openai-api and openai-api-api must never overwrite OPENAI_API_KEY or each other's keys.
    applyProviderSetup(
      { name: "openai-api", builtin: false, api: "responses", baseURL: "https://o2.example/v1", key: "sk-o2", model: "gpt-x", save: true },
      { home, shell: { ...env }, env, providers: sessionProviders, typed, useProvider },
    );
    applyProviderSetup(
      { name: "openai-api-api", builtin: false, api: "responses", baseURL: "https://o3.example/v1", key: "sk-o3", model: "gpt-x", save: true },
      { home, shell: { ...env }, env, providers: sessionProviders, typed, useProvider },
    );
    assert.equal(env.OPENAI_API_KEY, "real-openai");
    assert.equal(sessionProviders["openai-api"].keyEnv, "OPENAI_API_API_KEY");
    assert.equal(sessionProviders["openai-api-api"].keyEnv, "OPENAI_API_API_API_KEY");
    const savedCreds = JSON.parse(fs.readFileSync(credPath, "utf8"));
    assert.equal(savedCreds.OPENAI_API_KEY, undefined);
    assert.equal(savedCreds.OPENAI_API_API_KEY, "sk-o2");
    assert.equal(savedCreds.OPENAI_API_API_API_KEY, "sk-o3");
    assert.deepEqual(remembered, ["openai-api", "openai-api-api"]);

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
      assert.match(seen.err, /--provider seen can't be used: RELAY_KEY is not set/);
      assert.deepEqual([...new Set(stub.requests.map((r) => r.headers.authorization))], ["Bearer hidden-test"]);
    } finally {
      await stub.close();
    }
  });

  test("a key from the environment is never sent to a saved relay URL", async () => {
    const stub = await stubServer(() => ({ status: 401, body: {} }));
    const home = tmp();
    fs.writeFileSync(path.join(home, "credentials.json"), JSON.stringify({ OPENAI_BASE_URL: stub.url, OPENAI_API_KEY: "relay-test" }));
    try {
      const args = ["-j", "-C", tmp(), "-m", "openai-compatible/m", "hi"];
      const r = await run(args, { PURE_HOME: home, OPENAI_API_KEY: "official-test" });
      assert.deepEqual(stub.requests, []);
      assert.notEqual(r.code, 0);
      assert.match(r.err, /saved OPENAI_BASE_URL and OPENAI_API_KEY are not used: OPENAI_API_KEY is set in the environment/);
      assert.doesNotMatch(r.err, /relay-test|official-test|127\.0\.0\.1|localhost/);
      // Without it, the saved pair is used together.
      await run(args, { PURE_HOME: home });
      assert.equal(stub.requests[0].headers.authorization, "Bearer relay-test");
    } finally {
      await stub.close();
    }
  });

  test("pure does not start with a key that may be for a URL saved without one, whichever provider it would use", async () => {
    const stub = await stubServer(() => ({ status: 401, body: {} }));
    const home = tmp();
    fs.writeFileSync(path.join(home, "credentials.json"), JSON.stringify({ OPENAI_BASE_URL: stub.url }));
    const own = { PURE_HOME: home, OPENAI_API_KEY: "gateway-test" };
    const other = { ANTHROPIC_API_KEY: "other-test", ANTHROPIC_BASE_URL: stub.url };
    const start = (model, extra) => run(["-j", "-C", tmp(), ...model, "hi"], { ...own, ...extra });
    try {
      // Nor does it turn to the other provider's key: that would send the task to another company.
      const stopped = await Promise.all([start(["-m", "openai/m"]), start([], other)]);
      assert.deepEqual(stub.requests, []);
      for (const r of stopped) {
        assert.equal(r.code, 2);
        assert.match(r.err, /^pure: can't tell which endpoint OPENAI_API_KEY in your environment is for/);
        assert.doesNotMatch(r.err, /gateway-test|other-test|127\.0\.0\.1|localhost/);
      }
      // A swarm worker takes the key its lead gave it. With nothing to do, it ends without a request.
      const [worker] = await Promise.all([
        run(["--rpc", "--worker", "-C", tmp(), "-m", "openai/m"], own),
        start(["-m", "openai/m"], { OPENAI_BASE_URL: stub.url }),
      ]);
      assert.equal(worker.code, 0);
      assert.deepEqual([...new Set(stub.requests.map((r) => r.headers.authorization))], ["Bearer gateway-test"]);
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

describe("a chosen provider without its key", () => {
  test("the TUI asks no other provider for its models before one is chosen in the setup", { timeout: 60_000 }, async (t) => {
    let asked;
    const first = new Promise((resolve) => (asked = resolve));
    const stub = await stubServer((r) => (asked(r.url), { body: { data: [{ id: "listed-model" }] } }));
    const home = tmp();
    const corp = { api: "chat", baseURL: `${stub.url}/corp`, keyEnv: "CORP_KEY", model: "m" };
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ provider: "corp", model: "m", providers: { corp } }));
    // The real command, whose pipes pass for a terminal.
    const terminal = `Object.assign(process.stdin, { isTTY: true, setRawMode() {} }); Object.assign(process.stdout, { isTTY: true, columns: 100, rows: 40 });`;
    const child = startPure(["-C", tmp()], {
      nodeArgs: ["--import", `data:text/javascript,${encodeURIComponent(terminal)}`],
      signal: t.signal,
      env: {
        PURE_HOME: home,
        CORP_KEY: "",
        ANTHROPIC_API_KEY: "made-up-a",
        ANTHROPIC_BASE_URL: stub.url,
        OPENAI_API_KEY: "made-up-o",
        OPENAI_BASE_URL: stub.url,
        TERM: "xterm-256color",
        COLORFGBG: "15;0",
      },
    });
    child.on("error", () => {}); // the test ran out of time
    const closed = new Promise((resolve) => child.on("close", resolve));
    let out = "";
    let look = () => {};
    child.stdout.on("data", (d) => ((out += d), look()));
    child.stderr.on("data", (d) => (out += d));
    const shows = (re) =>
      new Promise((resolve, reject) => {
        look = () => re.test(out) && resolve();
        void closed.then(() => reject(new Error(`pure ended: ${out}`)));
        look();
      });
    try {
      await shows(/the saved provider "corp" can't be used: CORP_KEY is not set[\s\S]*An official API key/);
      child.stdin.write("2");
      await shows(/using openai\//);
      assert.deepEqual(stub.requests, []);
      // Now that OpenAI is chosen, the picker does ask it: what was sent before would have come here too.
      child.stdin.write("/model");
      await shows(/list the models/);
      child.stdin.write("\r");
      assert.match(await first, /\/models$/);
    } finally {
      child.kill();
      await closed;
      await stub.close();
    }
  });

  test("nothing goes to another one that has its key: not in a one-shot run, not over --rpc", async () => {
    const stub = await stubServer(() => ({ status: 500, body: {} }));
    const home = tmp();
    const corp = { api: "chat", baseURL: `${stub.url}/corp`, keyEnv: "CORP_KEY", model: "m" };
    const config = (more) => fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ providers: { corp }, ...more }));
    const env = {
      PURE_HOME: home,
      CORP_KEY: "",
      ANTHROPIC_API_KEY: "made-up-a",
      ANTHROPIC_BASE_URL: stub.url,
      OPENAI_API_KEY: "made-up-o",
      OPENAI_BASE_URL: stub.url,
    };
    try {
      config({ provider: "corp", model: "m" });
      for (const args of [["hi"], ["-j", "hi"], ["-j", "-P", "corp", "hi"], ["-j", "-m", "corp/m", "hi"], ["--rpc", "-P", "corp"]]) {
        const r = await run(["-C", tmp(), ...args], env);
        assert.deepEqual([r.code, r.out], [2, ""], args.join(" "));
        assert.match(r.err, /^pure: .*corp.* can't be used: CORP_KEY is not set$/m);
        assert.doesNotMatch(r.err, /made-up|127\.0\.0\.1/);
      }
      // A client can repair it, so it starts. Its input is at its end here.
      const rpc = await run(["--rpc", "-C", tmp()], env);
      assert.equal(rpc.code, 0, rpc.err);
      assert.deepEqual(stub.requests, []);
    } finally {
      await stub.close();
    }
  });
});
