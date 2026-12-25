// What the answers of /provider and the first-run setup change: the environment, the session's providers and the files.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { credentialsFile, loadCredentials } from "../dist/config/credentials.js";
import { readConfig, saveUserConfig, userConfigFile } from "../dist/config/settings.js";
import { configureKey, configureProvider } from "../dist/modes/interactive/configure-provider.js";

const RELAY = "https://relay.test/v1";
/** A home, an environment and the session's providers; `restart` reads the saved keys into a fresh environment. */
function setup({ env = {}, providers = {}, saved } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pure-provider-"));
  if (saved) fs.writeFileSync(credentialsFile(home), JSON.stringify(saved));
  if (Object.keys(providers).length) saveUserConfig(home, { providers });
  const ctx = { home, env, providers, typed: new Set() };
  return {
    ...ctx,
    add: (name, rest) => configureProvider({ name, builtin: false, api: "chat", baseURL: RELAY, save: true, ...rest }, ctx),
    edit: (name, rest) => configureProvider({ name, builtin: name === "openai", save: true, ...rest }, ctx),
    key: (provider, key, save = true) => configureKey(provider, key, save, ctx),
    file: () => (fs.existsSync(credentialsFile(home)) ? JSON.parse(fs.readFileSync(credentialsFile(home), "utf8")) : {}),
    config: () => readConfig(userConfigFile(home)).providers,
    restart: (shell = {}) => (loadCredentials(home, shell), shell),
  };
}

describe("a new provider's key variable", () => {
  test("is named after the provider", () => {
    const t = setup();
    t.add("my-api", { key: "k-1", model: "m" });
    assert.deepEqual(t.providers, { "my-api": { api: "chat", baseURL: RELAY, keyEnv: "MY_API_KEY", model: "m" } });
    assert.deepEqual(t.config(), t.providers);
    assert.deepEqual(t.restart(), { MY_API_KEY: "k-1" });
  });
});

describe("a name that is taken", () => {
  const relay = { api: "chat", baseURL: RELAY, keyEnv: "RELAY_API_KEY", model: "m" };

  test("changing a provider on purpose keeps what was not typed", () => {
    const t = setup({ env: { RELAY_API_KEY: "stored" }, providers: { relay } });
    t.edit("relay", { baseURL: "https://new.test" });
    assert.deepEqual(t.config(), { relay: { ...relay, baseURL: "https://new.test" } });
    t.edit("relay", { key: "k-2" });
    assert.deepEqual(t.providers, { relay: { ...relay, baseURL: "https://new.test" } });
    assert.equal(t.env.RELAY_API_KEY, "k-2");
    assert.deepEqual(t.file(), { RELAY_API_KEY: "k-2" });
  });
});

describe("OpenAI's endpoint and key are saved as a pair", () => {
  test("both typed: used together at the next start, or, beside another key, not at all", () => {
    const t = setup({ env: { OPENAI_API_KEY: "official" } });
    t.edit("openai", { baseURL: RELAY, key: "relay-key" });
    assert.deepEqual(t.env, { OPENAI_API_KEY: "relay-key", OPENAI_BASE_URL: RELAY });
    assert.deepEqual(t.restart(), { OPENAI_API_KEY: "relay-key", OPENAI_BASE_URL: RELAY });
    assert.deepEqual(t.restart({ OPENAI_API_KEY: "official" }), { OPENAI_API_KEY: "official" });
  });

  test("only the endpoint typed: saved when its key is, else kept for the session and said so", () => {
    const saved = setup({ env: { OPENAI_API_KEY: "k" }, saved: { OPENAI_API_KEY: "k" } });
    saved.edit("openai", { baseURL: RELAY });
    assert.deepEqual(saved.file(), { OPENAI_API_KEY: "k", OPENAI_BASE_URL: RELAY });
    const shell = setup({ env: { OPENAI_API_KEY: "from-shell" } });
    const { lines, saved: kept } = shell.edit("openai", { baseURL: RELAY });
    assert.equal(kept, false);
    assert.equal(shell.env.OPENAI_BASE_URL, RELAY);
    assert.deepEqual(shell.file(), {}, "the shell's key is not copied to disk");
    assert.match(lines.join("\n"), /session only[\s\S]*type the key/);
    assert.doesNotMatch(lines.join("\n"), /relay\.test|from-shell/);
  });

  test("a key saved for the default endpoint drops an old saved URL, in /provider and in the first-run setup", () => {
    const old = { OPENAI_BASE_URL: RELAY, OPENAI_API_KEY: "relay-key", ANTHROPIC_API_KEY: "a" };
    const t = setup({ env: { OPENAI_API_KEY: "official" }, saved: old });
    t.edit("openai", { key: "official-2" });
    assert.deepEqual(t.restart(), { OPENAI_API_KEY: "official-2", ANTHROPIC_API_KEY: "a" });
    const first = setup({ saved: { OPENAI_BASE_URL: RELAY } });
    first.key("openai", "official");
    assert.deepEqual(first.restart(), { OPENAI_API_KEY: "official" });
  });

  test("a key typed for the endpoint in use is saved with that endpoint", () => {
    const t = setup({ env: { OPENAI_API_KEY: "k", OPENAI_BASE_URL: RELAY } });
    t.edit("openai", { key: "k-2" });
    assert.deepEqual(t.file(), { OPENAI_API_KEY: "k-2", OPENAI_BASE_URL: RELAY });
  });
});

test("when the credentials file can't be read, nothing is changed anywhere", () => {
  const t = setup({ env: { OPENAI_API_KEY: "official" } });
  fs.writeFileSync(credentialsFile(t.home), '{ "OPENAI_API_KEY": "sk-half');
  for (const change of [() => t.add("relay", { key: "k" }), () => t.edit("openai", { key: "k" }), () => t.key("openai", "k")])
    assert.throws(change, (err) => err.message.includes("credentials.json") && !/sk-half/.test(err.message));
  assert.deepEqual([t.env, t.providers, t.config()], [{ OPENAI_API_KEY: "official" }, {}, undefined]);
  assert.equal(fs.readFileSync(credentialsFile(t.home), "utf8"), '{ "OPENAI_API_KEY": "sk-half');
});
