// What the answers of /provider and the first-run setup change: the environment, the session's providers and the files.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { credentialsFile, loadCredentials } from "../dist/config/credentials.js";
import { readConfig, saveUserConfig, userConfigFile } from "../dist/config/settings.js";
import { configureKey, configureProvider } from "../dist/config/configure-provider.js";

const RELAY = "https://relay.test/v1";
/** A home and a session started in it from the shell's `env`; `restart` reads the saved keys into a fresh environment. */
function setup({ env = {}, providers = {}, saved } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "pure-provider-"));
  if (saved) fs.writeFileSync(credentialsFile(home), JSON.stringify(saved));
  if (Object.keys(providers).length) saveUserConfig(home, { providers });
  const ctx = { home, shell: { ...env }, env, providers, typed: new Set() };
  loadCredentials(home, env);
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

test("a new model is saved beside what another pure makes of the provider meanwhile", (t) => {
  const own = { api: "chat", baseURL: RELAY, keyEnv: "RELAY_API_KEY", model: "m1" };
  const s = setup({ env: { RELAY_API_KEY: "k-1" }, providers: { relay: own } });
  const theirs = { ...own, baseURL: "https://moved.test/v1" };
  const { fsyncSync } = fs;
  let others = 1;
  // While the new file goes to the disk, the other pure changes the old one.
  t.mock.method(fs, "fsyncSync", (fd) => {
    fsyncSync(fd);
    if (others-- > 0) fs.writeFileSync(userConfigFile(s.home), JSON.stringify({ providers: { relay: theirs } }));
  });
  s.edit("relay", { model: "m2" });
  assert.deepEqual(s.config(), { relay: { ...theirs, model: "m2" } });
});

describe("a new provider's key variable", () => {
  test("is named after the provider", () => {
    const t = setup();
    t.add("my-api", { key: "k-1", model: "m" });
    assert.deepEqual(t.providers, { "my-api": { api: "chat", baseURL: RELAY, keyEnv: "MY_API_KEY", model: "m" } });
    assert.deepEqual(t.config(), t.providers);
    assert.deepEqual(t.restart(), { MY_API_KEY: "k-1" });
  });

  test("is never a built-in provider's", () => {
    for (const [name, variable] of [
      ["openai-api", "OPENAI_API_KEY"],
      ["anthropic_api", "ANTHROPIC_API_KEY"],
    ]) {
      for (const env of [{ [variable]: "official" }, {}]) {
        const t = setup({ env: { ...env }, saved: { [variable]: "official" } });
        t.add(name, { key: "relay-key" });
        const { keyEnv } = t.providers[name];
        assert.notEqual(keyEnv, variable);
        assert.equal(t.env[keyEnv], "relay-key");
        assert.equal(t.env[variable], "official", "the official key is untouched");
        assert.deepEqual(t.file(), { [variable]: "official", [keyEnv]: "relay-key" });
        assert.equal(t.restart()[keyEnv], "relay-key", "and the new one is read at the next start");
      }
    }
  });

  test("is never another provider's, by either spelling or by a keyEnv the user wrote", () => {
    const own = { api: "chat", baseURL: "https://other.test", keyEnv: "THIRD_API_KEY" };
    const t = setup({ providers: { other: own } });
    t.add("my-relay", { key: "k-1" });
    t.add("my_relay", { key: "k-2" });
    t.add("third", { key: "k-3" });
    const vars = Object.values(t.providers).map((p) => p.keyEnv);
    assert.equal(new Set(vars).size, 4, vars.join());
    assert.deepEqual([t.env[t.providers["my-relay"].keyEnv], t.env[t.providers.my_relay.keyEnv]], ["k-1", "k-2"]);
    assert.equal(t.env.THIRD_API_KEY, undefined);
  });

  test("is never one the environment holds another key in: that key would go to the new endpoint", () => {
    const t = setup({ env: { DEEPSEEK_API_KEY: "official" } });
    t.add("deepseek", { key: "relay-key" });
    assert.equal(t.env.DEEPSEEK_API_KEY, "official");
    const next = t.restart({ DEEPSEEK_API_KEY: "official" });
    assert.equal(next[t.providers.deepseek.keyEnv], "relay-key");
  });

  test("an existing provider that shares a variable gets its own when a new key is typed", () => {
    const t = setup({ env: { OPENAI_API_KEY: "official" }, providers: { gate: { api: "chat", baseURL: RELAY, keyEnv: "OPENAI_API_KEY" } } });
    t.edit("gate", { baseURL: "https://gate.test" });
    assert.equal(t.providers.gate.keyEnv, "OPENAI_API_KEY", "sharing it stays as the user wrote it");
    t.edit("gate", { key: "gate-key" });
    assert.equal(t.env.OPENAI_API_KEY, "official");
    assert.equal(t.env[t.providers.gate.keyEnv], "gate-key");
  });
});

test("a key typed for a provider whose variable the file can't set moves to one it can", () => {
  const relay = { api: "chat", baseURL: RELAY, keyEnv: "RELAY_KEY" };
  const t = setup({ providers: { relay } });
  t.edit("relay", { key: "k-1" });
  assert.deepEqual(t.config(), { relay: { ...relay, keyEnv: "RELAY_API_KEY" } });
  assert.deepEqual(t.restart(), { RELAY_API_KEY: "k-1" });
  // Without a typed key, the user's own choice of variable stays.
  const kept = setup({ env: { RELAY_KEY: "k" }, providers: { relay } });
  kept.edit("relay", { baseURL: "https://new.test" });
  assert.equal(kept.config().relay.keyEnv, "RELAY_KEY");
});

test("a new key for a provider whose variable the shell sets moves to one of its own, so the shell's never goes to the new host", () => {
  const relay = { api: "chat", baseURL: RELAY, keyEnv: "RELAY_API_KEY" };
  const t = setup({ env: { RELAY_API_KEY: "shell" }, providers: { relay } });
  t.edit("relay", { baseURL: "https://new.test", key: "typed" });
  const { keyEnv } = t.config().relay;
  assert.equal(t.restart({ RELAY_API_KEY: "shell" })[keyEnv], "typed");
  assert.equal(t.env.RELAY_API_KEY, "shell");
  t.edit("relay", { key: "typed-2" });
  assert.equal(t.config().relay.keyEnv, keyEnv, "a second key stays there");
  // A key that is saved, or typed before, is the provider's own to replace.
  const saved = setup({ providers: { relay }, saved: { RELAY_API_KEY: "old" } });
  saved.edit("relay", { key: "new" });
  assert.deepEqual(saved.file(), { RELAY_API_KEY: "new" });
});

test("the shell's variable is told from the saved one also when both hold the same key", () => {
  const relay = { api: "chat", baseURL: RELAY, keyEnv: "RELAY_API_KEY" };
  const shell = { RELAY_API_KEY: "k-1" };
  const used = (t) => t.restart({ ...shell })[t.config().relay.keyEnv];
  const both = setup({ env: { ...shell }, providers: { relay }, saved: shell });
  both.edit("relay", { baseURL: "https://new.test", key: "k-2" });
  assert.equal(used(both), "k-2");
  const again = setup({ env: { ...shell }, providers: { relay } });
  again.edit("relay", { key: "k-1" });
  again.edit("relay", { baseURL: "https://new.test", key: "k-2" });
  assert.equal(used(again), "k-2");
});

test("what is typed over a variable that the shell sets is said not to last", () => {
  const gate = { api: "chat", baseURL: RELAY, keyEnv: "OPENAI_API_KEY" };
  for (const saved of [undefined, { OPENAI_API_KEY: "old" }]) {
    const t = setup({ env: { OPENAI_API_KEY: "shell" }, providers: { gate }, saved });
    t.edit("openai", { key: "typed", save: false });
    const says = /OPENAI_API_KEY is also set in your environment: the next start uses that/;
    assert.match(t.edit("gate", { baseURL: "https://new.test" }).lines.join("\n"), says);
    assert.match(t.edit("openai", {}).lines.join("\n"), says);
    assert.equal(t.restart({ OPENAI_API_KEY: "shell" }).OPENAI_API_KEY, "shell");
  }
  const url = setup({ env: { OPENAI_BASE_URL: RELAY } });
  assert.match(url.edit("openai", { baseURL: "https://new.test", key: "k" }).lines.join("\n"), /OPENAI_BASE_URL is also set in your environment/);
  const free = setup();
  assert.doesNotMatch(free.edit("openai", { key: "k" }).lines.join("\n"), /environment/);
});

test("saving a provider that shares a key typed for the session only says what the next start uses", () => {
  const gate = { api: "chat", baseURL: RELAY, keyEnv: "OPENAI_API_KEY" };
  for (const [saved, says] of [
    [{ OPENAI_API_KEY: "old" }, /OPENAI_API_KEY is shared.*the next start uses the one saved before/],
    [{}, /OPENAI_API_KEY is shared.*the next start uses none/],
  ]) {
    const t = setup({ providers: { gate }, saved });
    t.edit("openai", { key: "typed", save: false });
    const { lines } = t.edit("gate", { baseURL: "https://new.test" });
    assert.match(lines.join("\n"), says);
    assert.deepEqual(t.file(), saved, "the key is not saved unasked");
    t.edit("openai", {});
    assert.doesNotMatch(t.edit("gate", {}).lines.join("\n"), /is shared/);
  }
});

describe("a name that is taken", () => {
  const relay = { api: "chat", baseURL: RELAY, keyEnv: "RELAY_API_KEY", model: "m" };

  test("adding under it changes nothing, so a stored key never goes to the new host", () => {
    for (const name of ["relay", "Relay", "OpenAI", "Anthropic"]) {
      const t = setup({ env: { RELAY_API_KEY: "stored" }, providers: { relay } });
      assert.throws(() => t.add(name, { baseURL: "https://new.test" }), /pick it in the list|built-in/, name);
      assert.deepEqual([t.providers, t.config(), t.env], [{ relay }, { relay }, { RELAY_API_KEY: "stored" }]);
    }
  });

  test("a provider saved by another pure since this one started counts too", () => {
    const t = setup();
    saveUserConfig(t.home, { providers: { relay } });
    assert.throws(() => t.add("relay", { key: "k" }), /pick it in the list/);
    t.add("relay-api", { key: "k" });
    assert.notEqual(t.providers["relay-api"].keyEnv, "RELAY_API_KEY");
    assert.deepEqual(t.config().relay, relay);
  });

  test("changing a provider on purpose keeps what was not typed", () => {
    const t = setup({ providers: { relay }, saved: { RELAY_API_KEY: "stored" } });
    t.edit("relay", { baseURL: "https://new.test" });
    assert.deepEqual(t.config(), { relay: { ...relay, baseURL: "https://new.test" } });
    t.edit("relay", { key: "k-2" });
    assert.deepEqual(t.providers, { relay: { ...relay, baseURL: "https://new.test" } });
    assert.equal(t.env.RELAY_API_KEY, "k-2");
    assert.deepEqual(t.file(), { RELAY_API_KEY: "k-2" });
  });

  test("typing a key for a provider whose keyEnv ends in _BASE_URL moves it to a *_API_KEY variable (#228)", () => {
    const baseKey = { api: "chat", baseURL: RELAY, keyEnv: "RELAY_BASE_URL", model: "m" };
    const t = setup({ providers: { relay: baseKey } });
    t.edit("relay", { key: "k-new" });
    assert.equal(t.providers.relay.keyEnv, "RELAY_API_KEY");
    assert.equal(t.config().relay.keyEnv, "RELAY_API_KEY");
    assert.deepEqual(t.file(), { RELAY_API_KEY: "k-new" });
    assert.deepEqual(t.restart(), { RELAY_API_KEY: "k-new" });

    // An existing paired *_BASE_URL + *_API_KEY in credentials.json stays paired when migrating away.
    const paired = setup({
      providers: { relay: baseKey },
      saved: { RELAY_BASE_URL: RELAY, RELAY_API_KEY: "k-old" },
    });
    paired.edit("relay", { key: "k-new" });
    assert.equal(paired.providers.relay.keyEnv, "RELAY_2_API_KEY");
    assert.deepEqual(paired.file(), { RELAY_BASE_URL: RELAY, RELAY_API_KEY: "k-old", RELAY_2_API_KEY: "k-new" });
    assert.deepEqual(paired.restart({ RELAY_BASE_URL: "https://other.test" }), {
      RELAY_BASE_URL: "https://other.test",
      RELAY_2_API_KEY: "k-new",
    });

    // A key that was saved as the *_BASE_URL goes, also beside another provider's *_API_KEY: it is no address.
    const beside = setup({
      providers: { relay: baseKey, other: { ...baseKey, keyEnv: "RELAY_API_KEY" } },
      saved: { RELAY_BASE_URL: "k-old", RELAY_API_KEY: "k-other" },
    });
    beside.edit("relay", { key: "k-new" });
    assert.deepEqual(beside.file(), { RELAY_API_KEY: "k-other", RELAY_2_API_KEY: "k-new" });
    assert.deepEqual(beside.restart(), { RELAY_API_KEY: "k-other", RELAY_2_API_KEY: "k-new" });

    // A new key for the other provider leaves this one's alone.
    const other = setup({
      providers: { relay: baseKey, other: { ...baseKey, keyEnv: "RELAY_API_KEY" } },
      saved: { RELAY_BASE_URL: "k-relay", RELAY_API_KEY: "k-old" },
    });
    other.edit("other", { key: "k-new" });
    assert.deepEqual(other.file(), { RELAY_BASE_URL: "k-relay", OTHER_API_KEY: "k-new" });

    // An address is one in any spelling; a value that is no text is none.
    for (const [value, kept] of [
      ["HTTPS://relay.test", true],
      [{ toString: 1 }, false],
    ]) {
      const odd = setup({ providers: { relay: baseKey }, saved: { RELAY_BASE_URL: value, RELAY_API_KEY: "k-other" } });
      odd.edit("relay", { key: "k-new" });
      assert.deepEqual(odd.file(), { ...(kept ? { RELAY_BASE_URL: value } : {}), RELAY_API_KEY: "k-other", RELAY_2_API_KEY: "k-new" });
    }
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
    const saved = setup({ saved: { OPENAI_API_KEY: "k" } });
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
  const url = () => t.edit("openai", { baseURL: RELAY });
  for (const change of [() => t.add("relay", { key: "k" }), () => t.edit("openai", { key: "k" }), url, () => t.key("openai", "k")])
    assert.throws(change, (err) => /credentials\.json.*nothing was saved.*fix or move the file/.test(err.message) && !/sk-half/.test(err.message));
  assert.deepEqual([t.env, t.providers, t.config()], [{ OPENAI_API_KEY: "official" }, {}, undefined]);
  assert.equal(fs.readFileSync(credentialsFile(t.home), "utf8"), '{ "OPENAI_API_KEY": "sk-half');
});

test("when the settings file can't be written, the saved key goes back to what it was: the old URL never gets the new key", () => {
  const relay = { api: "chat", baseURL: RELAY, keyEnv: "RELAY_API_KEY" };
  const t = setup({ saved: { RELAY_API_KEY: "old", OTHER_API_KEY: "o" }, providers: { relay } });
  fs.rmSync(userConfigFile(t.home));
  fs.mkdirSync(userConfigFile(t.home));
  assert.throws(() => t.edit("relay", { baseURL: "https://new.test", key: "new" }));
  assert.deepEqual(t.file(), { RELAY_API_KEY: "old", OTHER_API_KEY: "o" });
  assert.deepEqual([t.env.RELAY_API_KEY, t.providers], ["old", { relay }]);
});

test("the first-run setup names the endpoint too when it saves the one in use", () => {
  const t = setup({ env: { ANTHROPIC_BASE_URL: RELAY } });
  assert.match(t.key("anthropic", "k").join("\n"), /^saved ANTHROPIC_API_KEY and ANTHROPIC_BASE_URL to /);
  assert.match(setup().key("anthropic", "k").join("\n"), /^saved ANTHROPIC_API_KEY to /);
});

describe("saving a provider whose key was typed for the session only", () => {
  test("saves that key too, so an older saved one never goes to the new host", () => {
    const relay = { api: "chat", baseURL: RELAY, keyEnv: "RELAY_API_KEY" };
    const t = setup({ providers: { relay }, saved: { RELAY_API_KEY: "old" } });
    t.edit("relay", { baseURL: "https://new.test", key: "new", save: false });
    assert.deepEqual([t.file(), t.config()], [{ RELAY_API_KEY: "old" }, { relay }], "nothing on disk yet");
    t.edit("relay", {});
    assert.equal(t.config().relay.baseURL, "https://new.test");
    assert.deepEqual(t.restart(), { RELAY_API_KEY: "new" });
  });

  test("a provider added for the session, then saved, still has its key at the next start", () => {
    const t = setup();
    t.add("mine", { key: "k", save: false });
    t.edit("mine", {});
    assert.deepEqual(t.restart(), { MINE_API_KEY: "k" });
  });

  test("OpenAI's key and endpoint typed for the session are saved as a pair", () => {
    const t = setup();
    t.key("openai", "k", false);
    t.edit("openai", { baseURL: RELAY, save: false });
    assert.deepEqual(t.file(), {});
    t.edit("openai", {});
    assert.deepEqual(t.restart(), { OPENAI_API_KEY: "k", OPENAI_BASE_URL: RELAY });
  });

  test("a key from the environment is still not copied to disk", () => {
    const t = setup({ env: { RELAY_API_KEY: "shell" }, providers: { relay: { api: "chat", baseURL: RELAY, keyEnv: "RELAY_API_KEY" } } });
    t.edit("relay", { baseURL: "https://new.test" });
    assert.deepEqual(t.file(), {});
  });
});

describe("avoiding credentials.json and *_BASE_URL collisions (#244)", () => {
  test("does not reuse or overwrite an unloaded saved key pair in credentials.json", () => {
    const saved = { RELAY_BASE_URL: "https://saved.test/v1", RELAY_API_KEY: "saved-key" };
    const t = setup({ env: { RELAY_BASE_URL: "https://shell.test/v1" }, saved });
    assert.equal(t.env.RELAY_API_KEY, undefined);
    t.add("relay", { key: "new-key" });
    const { keyEnv } = t.providers.relay;
    assert.notEqual(keyEnv, "RELAY_API_KEY");
    assert.deepEqual(t.file(), { ...saved, [keyEnv]: "new-key" });
    const next = t.restart({ RELAY_BASE_URL: "https://shell.test/v1" });
    assert.equal(next[keyEnv], "new-key");
    assert.equal(next.RELAY_API_KEY, undefined);
  });

  test("does not resurrect an orphaned *_BASE_URL in credentials.json", () => {
    const t = setup({ saved: { DEEPSEEK_BASE_URL: "https://old-untrusted.test/v1" } });
    t.add("deepseek", { key: "new-key" });
    const { keyEnv } = t.providers.deepseek;
    assert.notEqual(keyEnv, "DEEPSEEK_API_KEY");
    assert.deepEqual(t.file(), { DEEPSEEK_BASE_URL: "https://old-untrusted.test/v1", [keyEnv]: "new-key" });
    const next = t.restart();
    assert.equal(next.DEEPSEEK_BASE_URL, undefined);
    assert.equal(next[keyEnv], "new-key");
  });

  test("avoids *_API_KEY when shell or env has a matching *_BASE_URL", () => {
    const fromShell = setup({ env: { FOO_BASE_URL: "https://shell.test/v1" } });
    fromShell.add("foo", { key: "k-1" });
    assert.notEqual(fromShell.providers.foo.keyEnv, "FOO_API_KEY");
    assert.equal(fromShell.restart({ FOO_BASE_URL: "https://shell.test/v1" })[fromShell.providers.foo.keyEnv], "k-1");

    const fromEnvOnly = setup();
    fromEnvOnly.env.FOO_BASE_URL = "https://session.test/v1";
    fromEnvOnly.add("foo", { key: "k-2" });
    assert.notEqual(fromEnvOnly.providers.foo.keyEnv, "FOO_API_KEY");
  });

  test("moves an existing custom provider off its keyEnv when paired with a saved or shell *_BASE_URL", () => {
    const foo = { api: "chat", baseURL: RELAY, keyEnv: "FOO_API_KEY" };

    const withSavedUrl = setup({ providers: { foo }, saved: { FOO_BASE_URL: "https://old.test/v1", FOO_API_KEY: "old-key" } });
    withSavedUrl.edit("foo", { key: "new-key" });
    assert.equal(withSavedUrl.config().foo.keyEnv, "FOO_2_API_KEY");
    assert.deepEqual(withSavedUrl.file(), { FOO_2_API_KEY: "new-key" }, "the replaced key is gone, with its address");
    assert.equal(withSavedUrl.restart().FOO_2_API_KEY, "new-key");

    const withOrphanUrl = setup({ providers: { foo }, saved: { FOO_BASE_URL: "https://old.test/v1" } });
    withOrphanUrl.edit("foo", { key: "new-key" });
    assert.equal(withOrphanUrl.config().foo.keyEnv, "FOO_2_API_KEY");
    assert.deepEqual(withOrphanUrl.restart(), { FOO_2_API_KEY: "new-key" });

    const withShellUrl = setup({ env: { FOO_BASE_URL: "https://shell.test/v1" }, providers: { foo } });
    withShellUrl.edit("foo", { key: "new-key" });
    assert.equal(withShellUrl.config().foo.keyEnv, "FOO_2_API_KEY");
    assert.equal(withShellUrl.restart({ FOO_BASE_URL: "https://shell.test/v1" }).FOO_2_API_KEY, "new-key");
  });

  test("matches existing keys and *_BASE_URL variables case-insensitively", () => {
    const savedKey = setup({ saved: { Relay_Api_Key: "saved-key" } });
    savedKey.add("relay", { key: "k-1" });
    assert.equal(savedKey.providers.relay.keyEnv, "RELAY_2_API_KEY");

    const savedUrl = setup({ saved: { relay_base_url: "https://old.test/v1" } });
    savedUrl.add("relay", { key: "k-2" });
    assert.equal(savedUrl.providers.relay.keyEnv, "RELAY_2_API_KEY");

    const shellUrl = setup({ env: { relay_base_url: "https://shell.test/v1" } });
    shellUrl.add("relay", { key: "k-3" });
    assert.equal(shellUrl.providers.relay.keyEnv, "RELAY_2_API_KEY");

    const foo = { api: "chat", baseURL: RELAY, keyEnv: "FOO_API_KEY" };
    const existingShellUrl = setup({ env: { foo_base_url: "https://shell.test/v1" }, providers: { foo } });
    existingShellUrl.edit("foo", { key: "k-4" });
    assert.equal(existingShellUrl.config().foo.keyEnv, "FOO_2_API_KEY");

    const existingShellKey = setup({ env: { Foo_Api_Key: "shell-key" }, providers: { foo } });
    existingShellKey.edit("foo", { key: "k-5" });
    assert.equal(existingShellKey.config().foo.keyEnv, "FOO_2_API_KEY");
  });

  test("saving a provider keeps the others in the file, also one that pure can't use", () => {
    const t = setup();
    const file = path.join(t.home, "config.json");
    const odd = { apy: "chat", baseUrl: RELAY };
    const read = fs.readFileSync;
    const inFile = () => JSON.parse(read(file, "utf8")).providers;
    fs.writeFileSync(file, JSON.stringify({ providers: { odd } }));
    t.add("relay", { key: "k-1" });
    assert.deepEqual(inFile().odd, odd);
    assert.deepEqual(Object.keys(inFile()), ["odd", "relay"]);
    // Another pure adds one between this one's look at the file and its save.
    let reads = 0;
    fs.readFileSync = (...args) => {
      const text = read(...args);
      if (args[0] === file && ++reads === 2) fs.writeFileSync(file, JSON.stringify({ providers: { ...inFile(), theirs: odd } }));
      return text;
    };
    try {
      t.add("mine", { key: "k-2" });
    } finally {
      fs.readFileSync = read;
    }
    assert.deepEqual(Object.keys(inFile()), ["odd", "relay", "theirs", "mine"]);
  });

  test("session-only setup ignores a corrupt credentials.json while save: true still fails closed", () => {
    const t = setup();
    fs.writeFileSync(credentialsFile(t.home), '{ "OPENAI_API_KEY": "sk-half');
    t.add("relay", { key: "session-key", save: false });
    assert.equal(t.providers.relay.keyEnv, "RELAY_API_KEY");
    assert.equal(t.env.RELAY_API_KEY, "session-key");
    assert.equal(t.config(), undefined);
    assert.equal(fs.readFileSync(credentialsFile(t.home), "utf8"), '{ "OPENAI_API_KEY": "sk-half');

    assert.throws(
      () => t.add("other", { key: "saved-key", save: true }),
      (err) => /credentials\.json.*nothing was saved.*fix or move the file/.test(err.message) && !/sk-half/.test(err.message),
    );
    assert.equal(t.providers.other, undefined);
    assert.equal(t.env.OTHER_API_KEY, undefined);

    // A saved URL without a key is never loaded: only the file shows that the name is taken.
    const orphan = setup({ saved: { RELAY_BASE_URL: "https://old.test/v1" } });
    orphan.add("relay", { key: "session-key", save: false });
    assert.equal(orphan.providers.relay.keyEnv, "RELAY_2_API_KEY");
    assert.deepEqual(orphan.file(), { RELAY_BASE_URL: "https://old.test/v1" });

    const valid = setup({ saved: { RELAY_BASE_URL: "https://saved.test/v1", RELAY_API_KEY: "saved-key" } });
    valid.add("relay", { key: "session-key", save: false });
    assert.equal(valid.providers.relay.keyEnv, "RELAY_2_API_KEY");
    valid.edit("relay", {});
    assert.deepEqual(valid.file(), { RELAY_BASE_URL: "https://saved.test/v1", RELAY_API_KEY: "saved-key", RELAY_2_API_KEY: "session-key" });
  });
});
