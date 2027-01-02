// Forgetting a provider: config/remove-provider.ts through the `remove_provider` request of `pure --rpc`.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { removeProvider } from "../dist/config/remove-provider.js";
import { api, client, tmp, toolThenDone } from "./cli-harness.mjs";

const KEY = "typed-secret-0123456789";
const URL_X = "https://x.example/v1";
const own = (more = {}) => ({ api: "chat", baseURL: URL_X, keyEnv: "X_API_KEY", model: "m1", ...more });

/** pure --rpc on a machine without credentials but those in these files and in `env`; `args`: more of the command line. */
async function start({ config, credentials, project, env = {}, args = [] }) {
  const [home, cwd] = [tmp(), tmp()];
  const put = (name, value) => value && fs.writeFileSync(path.join(home, name), JSON.stringify(value));
  put("config.json", config);
  put("credentials.json", credentials);
  if (project) {
    fs.mkdirSync(path.join(cwd, ".pure"));
    fs.writeFileSync(path.join(cwd, ".pure", "config.json"), JSON.stringify(project));
  }
  const none = { ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_BASE_URL: "", ANTHROPIC_CONFIG_DIR: home, ANTHROPIC_PROFILE: "" };
  const c = await client(["-C", cwd, ...args], { PURE_HOME: home, ...none, ...env });
  const read = (name) => (fs.existsSync(path.join(home, name)) ? JSON.parse(fs.readFileSync(path.join(home, name), "utf8")) : undefined);
  const remove = (name) => c.ask({ type: "remove_provider", name });
  const inUse = ({ state }) => [state.provider, state.model];
  const configured = async () => Object.fromEntries((await c.ask({ type: "providers" })).providers.map((p) => [p.name, p.configured]));
  return { c, home, read, remove, inUse, configured };
}

describe("--rpc: removing a provider", () => {
  test("one of the user's own, in use: entry, key and default go, and none is left", async () => {
    const { c, read, remove, inUse } = await start({
      config: { provider: "x", model: "m1", effort: "low", providers: { x: own() } },
      credentials: { X_API_KEY: KEY, OTHER_API_KEY: "other" },
    });
    assert.equal(c.ready.provider, "x");
    const reply = await remove("x");
    assert.deepEqual([reply.type, reply.name, reply.kept, inUse(reply)], ["provider_removed", "x", [], [null, null]]);
    assert.deepEqual([read("config.json"), read("credentials.json")], [{ effort: "low" }, { OTHER_API_KEY: "other" }]);
    assert.equal((await c.ask({ type: "prompt", content: "hi" })).message, "no provider is set up");
    assert.equal((await remove("x")).message, "there is no provider x");
    // The name and its variable are free again.
    const again = await c.ask({ type: "setup", provider: "x", api: "chat", baseURL: URL_X, key: "new-secret-1", model: "m2", save: true });
    assert.deepEqual([again.provider, again.model], ["x", "m2"]);
    await c.close();
    assert.deepEqual(read("credentials.json"), { OTHER_API_KEY: "other", X_API_KEY: "new-secret-1" });
    assert.doesNotMatch(c.output(), new RegExp(`${KEY}|new-secret`));
  });

  test("one that is not in use: the one in use stays", async () => {
    const { c, read, remove, inUse } = await start({
      config: { provider: "y", model: "m3", providers: { x: own(), y: own({ keyEnv: "Y_API_KEY" }) } },
      credentials: { X_API_KEY: KEY, Y_API_KEY: "y-key" },
    });
    assert.deepEqual(inUse(await remove("x")), ["y", "m3"]);
    await c.close();
    assert.deepEqual(read("config.json"), { provider: "y", model: "m3", providers: { y: own({ keyEnv: "Y_API_KEY" }) } });
    assert.deepEqual(read("credentials.json"), { Y_API_KEY: "y-key" });
  });

  test("the key of another provider stays when its variable is named like an address beside the removed key", async () => {
    const { c, read, remove, configured } = await start({
      config: { providers: { x: own(), y: own({ keyEnv: "X_BASE_URL" }) } },
      credentials: { X_API_KEY: KEY, X_BASE_URL: "y-key" },
    });
    assert.deepEqual((await remove("x")).kept, [{ name: "X_BASE_URL", reason: "shared" }]);
    assert.equal((await configured()).y, true);
    await c.close();
    assert.deepEqual(read("credentials.json"), { X_BASE_URL: "y-key" });
  });

  test("a key that another provider uses stays, and is named", async () => {
    const { c, read, remove, configured } = await start({
      config: { providers: { x: own(), y: own() } },
      credentials: { X_API_KEY: KEY },
    });
    assert.deepEqual((await remove("x")).kept, [{ name: "X_API_KEY", reason: "shared" }]);
    assert.equal((await configured()).y, true);
    await c.close();
    assert.deepEqual(read("credentials.json"), { X_API_KEY: KEY });
  });

  test("the key that the settings file names now goes too, and stays with whoever else uses it", async () => {
    const { c, home, read, remove } = await start({
      config: { providers: { x: own(), y: own({ keyEnv: "Y_API_KEY" }) } },
      credentials: { X_API_KEY: KEY, X_2_API_KEY: "second", Y_API_KEY: "y-key" },
    });
    const write = (x) => fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ providers: { x, y: own({ keyEnv: "Y_API_KEY" }) } }));
    write(own({ keyEnv: "X_2_API_KEY" })); // by another pure, or by hand
    assert.deepEqual((await remove("x")).kept, []);
    assert.deepEqual(read("credentials.json"), { Y_API_KEY: "y-key" });
    await c.ask({ type: "setup", provider: "x", api: "chat", baseURL: URL_X, key: KEY, model: "m1", save: true });
    write(own({ keyEnv: "Y_API_KEY" }));
    assert.deepEqual((await remove("x")).kept, [{ name: "Y_API_KEY", reason: "shared" }]);
    await c.close();
    assert.deepEqual(read("credentials.json"), { Y_API_KEY: "y-key" });
    assert.deepEqual(read("config.json"), { providers: { y: own({ keyEnv: "Y_API_KEY" }) } });
  });

  test("a key typed for this session only in a variable of its own: the saved one goes with it", async () => {
    const { c, read, remove, configured } = await start({
      config: { providers: { x: own() } },
      credentials: { X_API_KEY: KEY },
      env: { X_BASE_URL: "https://elsewhere.example/v1" },
    });
    await c.ask({ type: "setup", provider: "x", key: "for-this-session", save: false });
    assert.equal((await configured()).x, true);
    assert.deepEqual((await remove("x")).kept, []);
    await c.close();
    assert.deepEqual(read("credentials.json"), {});
    assert.deepEqual(read("config.json"), {});
  });

  test("a new key that went to another variable: neither is left; a saved key that only looks like one stays and is named", async () => {
    for (const env of [{ X_BASE_URL: "https://elsewhere.example/v1" }, { X_API_KEY: "from-the-shell" }]) {
      const { c, read, remove } = await start({
        config: { providers: { x: own(), x_4: own({ keyEnv: "X_4_API_KEY" }) } },
        credentials: { X_API_KEY: KEY, X_3_API_KEY: "left", X_4_API_KEY: "of x_4" },
        env,
      });
      await c.ask({ type: "setup", provider: "x", key: "new-secret-1", save: true });
      assert.deepEqual(read("credentials.json"), { X_2_API_KEY: "new-secret-1", X_3_API_KEY: "left", X_4_API_KEY: "of x_4" });
      assert.deepEqual((await remove("x")).kept, [{ name: "X_3_API_KEY", reason: "unused" }]);
      await c.close();
      assert.deepEqual(read("credentials.json"), { X_3_API_KEY: "left", X_4_API_KEY: "of x_4" });
    }
  });

  test("a setup without a key takes none away, also when the settings file names another variable by now", async () => {
    const credentials = { X_API_KEY: KEY, X_2_API_KEY: "second" };
    const { c, home, read, configured } = await start({ config: { providers: { x: own() } }, credentials });
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ providers: { x: own({ keyEnv: "X_2_API_KEY" }) } })); // by another pure
    const reply = await c.ask({ type: "setup", provider: "x", model: "m2", save: true });
    assert.deepEqual([reply.type, reply.provider, reply.model], ["state", "x", "m2"]);
    assert.equal((await configured()).x, true);
    await c.close();
    assert.deepEqual(read("credentials.json"), credentials);
    assert.deepEqual(read("config.json").providers, { x: own({ keyEnv: "X_2_API_KEY", model: "m2" }) });
  });

  test("a new key in another variable: the address saved with the old one goes too, and a key that any entry names stays", async () => {
    const setup = { type: "setup", provider: "x", key: "new-secret-1", save: true };
    const credentials = { X_API_KEY: KEY, X_BASE_URL: URL_X };
    const first = await start({ config: { providers: { x: own() } }, credentials });
    await first.c.ask(setup);
    assert.deepEqual(first.read("credentials.json"), { X_2_API_KEY: "new-secret-1" });
    assert.deepEqual((await first.remove("x")).kept, []);
    await first.c.close();
    assert.deepEqual(first.read("credentials.json"), {});

    const second = await start({ config: { providers: { x: own(), odd: { baseURL: 7, keyEnv: "X_API_KEY" } } }, credentials });
    await second.c.ask(setup);
    await second.c.close();
    assert.deepEqual(second.read("credentials.json"), { ...credentials, X_2_API_KEY: "new-secret-1" });
  });

  test("a variable of openai is not taken as the key of another", async () => {
    const files = {
      config: { providers: { x: own({ keyEnv: "OPENAI_BASE_URL" }) } },
      credentials: { OPENAI_API_KEY: KEY, OPENAI_BASE_URL: URL_X },
    };
    const other = await start(files);
    await other.c.ask({ type: "setup", provider: "x", key: "new-secret-1", save: true });
    await other.c.close();
    assert.deepEqual(other.read("credentials.json"), { ...files.credentials, X_API_KEY: "new-secret-1" });

    const { c, read, remove } = await start(files);
    assert.deepEqual((await remove("x")).kept, [{ name: "OPENAI_BASE_URL", reason: "shared" }]);
    await c.close();
    assert.deepEqual(read("credentials.json"), { OPENAI_API_KEY: KEY, OPENAI_BASE_URL: URL_X });
  });

  test("a shared key that is only on the disk is named too", async () => {
    const { c, home, remove } = await start({ config: { providers: { x: own(), y: own() } } });
    fs.writeFileSync(path.join(home, "credentials.json"), JSON.stringify({ X_API_KEY: KEY })); // by another pure
    assert.deepEqual((await remove("x")).kept, [{ name: "X_API_KEY", reason: "shared" }]);
    await c.close();
  });

  test("on Windows the case of a variable's name does not matter", { skip: process.platform !== "win32" }, async () => {
    const { c, read, remove } = await start({ config: { providers: { x: own({ keyEnv: "x_api_key" }) } }, credentials: { X_API_KEY: KEY } });
    assert.deepEqual((await remove("x")).kept, []);
    await c.close();
    assert.deepEqual(read("credentials.json"), {});
  });

  test("an address saved beside the key goes with it", async () => {
    const credentials = { X_API_KEY: KEY, X_BASE_URL: URL_X, OTHER_BASE_URL: URL_X };
    const { c, read, remove } = await start({ config: { providers: { x: own() } }, credentials });
    assert.deepEqual((await remove("x")).kept, []);
    await c.close();
    assert.deepEqual(read("credentials.json"), { OTHER_BASE_URL: URL_X });
  });

  test("a settings file that pure can't use as a whole: the entry goes and the rest stays, or nothing changes", async () => {
    const { c, home, read, remove, configured } = await start({ config: { providers: { x: own(), y: own() } }, credentials: { X_API_KEY: KEY } });
    const write = (text) => fs.writeFileSync(path.join(home, "config.json"), text);
    for (const broken of ["{ broken", "[]", '{"providers":[]}']) {
      write(broken);
      assert.match((await remove("x")).message, /JSON object/);
      assert.deepEqual([read("credentials.json"), (await configured()).x], [{ X_API_KEY: KEY }, true]);
    }
    const odd = { baseURL: 7, keyEnv: "X_API_KEY" };
    write(JSON.stringify({ providers: { x: own(), odd } }));
    assert.deepEqual((await remove("x")).kept, [{ name: "X_API_KEY", reason: "shared" }]);
    assert.deepEqual([read("config.json"), read("credentials.json")], [{ providers: { odd } }, { X_API_KEY: KEY }]);
    await c.close();
  });

  test("the key of openai is not taken from a provider that uses it too", async () => {
    const config = { providers: { x: own({ keyEnv: "OPENAI_API_KEY" }) } };
    const { c, read, remove } = await start({ config, credentials: { OPENAI_API_KEY: KEY } });
    assert.equal((await remove("openai")).message, "the key of openai is also that of x: remove it first");
    assert.deepEqual([read("config.json"), read("credentials.json")], [config, { OPENAI_API_KEY: KEY }]);
    await remove("x");
    assert.deepEqual((await remove("openai")).kept, []);
    await c.close();
    assert.deepEqual(read("credentials.json"), {});
  });

  test("openai: its address goes with its key, and the next one is what a start would pick", async () => {
    const { c, read, remove, inUse, configured } = await start({
      config: { provider: "openai", model: "gpt-x" },
      credentials: { OPENAI_API_KEY: KEY, OPENAI_BASE_URL: URL_X },
      env: { ANTHROPIC_API_KEY: "from-the-shell" },
    });
    assert.equal(c.ready.provider, "openai");
    const reply = await remove("openai");
    assert.equal(inUse(reply)[0], "anthropic");
    assert.equal((await configured()).openai, false);
    await c.close();
    assert.deepEqual([read("config.json"), read("credentials.json")], [{}, {}]);
  });

  test("while a provider is still chosen, another one that has its key is not gone on with; a setup is", async () => {
    const others = { ANTHROPIC_API_KEY: "made-up-a", OPENAI_API_KEY: "made-up-o", OPENAI_BASE_URL: "", PURE_MODEL: "" };
    const providers = { x: own(), y: own({ keyEnv: "Y_API_KEY", model: "m2" }) };
    const gone = "it is none of anthropic, openai, openai-compatible, y";
    for (const [config, env, args, problem] of [
      [{ provider: "x" }, { PURE_PROVIDER: "x" }, [], `PURE_PROVIDER x can't be used: ${gone}`],
      [
        {},
        { PURE_PROVIDER: "", PURE_MODEL: "x/m1" },
        [],
        `PURE_MODEL x/m1 can't be used: "x" is no provider that is set up (anthropic, openai, openai-compatible, y)`,
      ],
      [{ provider: "y", model: "m3" }, { PURE_PROVIDER: "" }, ["-m", "x/m1"], 'the saved provider "y" can\'t be used: Y_API_KEY is not set'],
    ]) {
      const { c, remove, inUse } = await start({
        config: { ...config, providers },
        credentials: { X_API_KEY: KEY },
        env: { ...others, ...env },
        args,
      });
      assert.equal(c.ready.provider, "x");
      const reply = await remove("x");
      assert.deepEqual([inUse(reply), reply.state.problem], [[null, null], problem]);
      assert.equal((await c.ask({ type: "prompt", content: "hi" })).message, `no provider is set up: ${problem}`);
      const { problem: left, ...state } = await c.ask({ type: "setup", provider: "y", key: "new-secret-1", save: true });
      assert.deepEqual([state.provider, state.model, left], ["y", config.model ?? "m2", undefined]);
      await c.close();
    }
  });

  test("while the chosen provider is not known, removing another one changes nothing about that", async () => {
    const env = { ANTHROPIC_API_KEY: "made-up-a", OPENAI_API_KEY: "made-up-o" };
    for (const [config, more, problem] of [
      [{}, { PURE_PROVIDER: "gone" }, /^PURE_PROVIDER gone can't be used: it is none of anthropic, openai, openai-compatible$/],
      [{ provider: "x", providers: { x: own({ api: "odd" }) } }, {}, /^the provider "x" in config\.json can't be used: bad value for "api"$/],
      [{ provider: "my corp" }, {}, /^"provider" in .*config\.json can't be used: a provider's name has/],
    ]) {
      const { c, remove, inUse } = await start({ config, env: { ...env, ...more } });
      assert.match(c.ready.problem ?? "", problem);
      for (const name of ["anthropic", "openai"]) {
        const reply = await remove(name);
        assert.deepEqual(inUse(reply), [null, null], name);
        assert.match(reply.state.problem, problem);
      }
      assert.match((await c.ask({ type: "prompt", content: "hi" })).message, /^no provider is set up: /);
      await c.close();
    }
  });

  test("openai-compatible without a key stays in use when openai is removed", async () => {
    const env = { ANTHROPIC_API_KEY: "made-up-a", OPENAI_BASE_URL: URL_X };
    const { c, remove, inUse } = await start({ env, args: ["-P", "openai-compatible", "-m", "m1"] });
    assert.deepEqual(inUse(await remove("openai")), ["openai-compatible", "m1"]);
    await c.close();
  });

  test("the provider that a flag names is gone back to, before one that only has its key", async () => {
    const { c, remove, inUse } = await start({
      config: { providers: { x: own(), y: own({ keyEnv: "Y_API_KEY", model: "m2" }) } },
      credentials: { X_API_KEY: KEY, Y_API_KEY: "y-key" },
      env: { ANTHROPIC_API_KEY: "made-up-a" },
      args: ["-P", "y"],
    });
    await c.ask({ type: "set", model: "x/m1" });
    assert.deepEqual(inUse(await remove("x")), ["y", "m2"]);
    // It is forgotten itself: the flag is about nothing any more.
    assert.equal(inUse(await remove("y"))[0], "anthropic");
    await c.close();
  });

  test("a project's provider that is used after a removal is said", async () => {
    const { c, remove, inUse } = await start({
      config: { providers: { x: own(), y: own({ keyEnv: "Y_API_KEY", model: "m2" }) } },
      credentials: { X_API_KEY: KEY, Y_API_KEY: "y-key" },
      project: { provider: "y" },
      args: ["-P", "x"],
    });
    const reply = await remove("x");
    assert.deepEqual(inUse(reply), ["y", "m2"]);
    assert.match(reply.notice ?? "", /config\.json: its provider "y" is used; you have saved none$/);
    await c.close();
  });

  test("an agent's own model finds no credentials of anthropic once they are removed", async () => {
    const { c, remove } = await start({ credentials: { ANTHROPIC_API_KEY: KEY } });
    const set = (model) => c.ask({ type: "set_agent", name: "explore", model });
    assert.equal((await set("anthropic/m")).type, "agents");
    await remove("anthropic");
    assert.match((await set("anthropic/m2")).message ?? "", /The agent explore can't use its model anthropic\/m2: there are no credentials for it/);
    await c.close();
  });

  test("what the environment sets stays and is named, and a key typed over it is forgotten", async () => {
    const { c, remove, inUse, configured } = await start({ env: { OPENAI_API_KEY: "from-the-shell" } });
    await c.ask({ type: "setup", provider: "openai", key: KEY, baseURL: URL_X, model: "gpt-x", save: false });
    const reply = await remove("openai");
    assert.deepEqual(reply.kept, [{ name: "OPENAI_API_KEY", reason: "environment" }]);
    assert.deepEqual(inUse(reply), ["openai", "gpt-x"], "still usable with the environment's key");
    const { providers } = await c.ask({ type: "providers" });
    assert.deepEqual(providers[0], { name: "openai", configured: true, baseURLSet: false }, "the typed address is gone");
    assert.equal((await configured()).anthropic, false);
    await c.close();
  });

  test("a next provider that has no address is not switched to", async () => {
    const env = { OPENAI_API_KEY: "from-the-shell", OPENAI_BASE_URL: "", PURE_PROVIDER: "openai-compatible", PURE_MODEL: "m7" };
    const { c, read, remove, inUse } = await start({
      config: { providers: { x: own() } },
      credentials: { X_API_KEY: KEY },
      env,
      args: ["-m", "x/m1"],
    });
    assert.equal(c.ready.provider, "x");
    const reply = await remove("x");
    assert.deepEqual([reply.type, inUse(reply)], ["provider_removed", [null, null]], reply.message);
    await c.close();
    assert.deepEqual([read("config.json"), read("credentials.json")], [{}, {}]);
  });

  test("openai-compatible stays in use when the environment sets its key and its address", async () => {
    const env = { OPENAI_API_KEY: "from-the-shell", OPENAI_BASE_URL: URL_X, PURE_PROVIDER: "", PURE_MODEL: "" };
    const { c, remove, inUse } = await start({ config: { provider: "openai-compatible", model: "m7" }, env });
    assert.deepEqual([c.ready.provider, c.ready.model], ["openai-compatible", "m7"]);
    assert.deepEqual(inUse(await remove("openai")), ["openai-compatible", "m7"]);
    await c.close();
  });

  test("anthropic: the saved key goes; a token of the environment is named", async () => {
    const saved = { ANTHROPIC_API_KEY: KEY };
    const first = await start({ credentials: saved });
    assert.equal(first.c.ready.provider, "anthropic");
    const reply = await first.remove("anthropic");
    assert.deepEqual([reply.kept, first.inUse(reply)], [[], [null, null]]);
    await first.c.close();
    assert.deepEqual(first.read("credentials.json"), {});

    const second = await start({ credentials: saved, env: { ANTHROPIC_AUTH_TOKEN: "token" } });
    const left = await second.remove("anthropic");
    assert.deepEqual([left.kept, left.state.provider], [[{ name: "ANTHROPIC_AUTH_TOKEN", reason: "environment" }], "anthropic"]);
    await second.c.close();
  });

  test("a settings file that cannot be changed: an error, and the key is still there", async () => {
    const config = { providers: { x: own() } };
    const { c, home, read, remove, configured } = await start({ config, credentials: { X_API_KEY: KEY } });
    fs.writeFileSync(path.join(home, "credentials.json"), "{ broken");
    assert.match((await remove("x")).message, /does not hold a JSON object/);
    assert.equal((await configured()).x, true);
    assert.deepEqual(read("config.json"), config);
    await c.close();
  });

  test("settings that can be read but not written: an error, and the key is back", (t) => {
    const home = tmp();
    const providers = { x: own() };
    const saved = { X_API_KEY: KEY, OTHER_API_KEY: "other" };
    const at = (name) => path.join(home, name);
    fs.writeFileSync(at("config.json"), JSON.stringify({ providers }));
    fs.writeFileSync(at("credentials.json"), JSON.stringify(saved));
    const access = fs.accessSync;
    let without;
    t.mock.method(fs, "accessSync", (file, mode) => {
      if (path.basename(file) !== "config.json") return access(file, mode);
      without = JSON.parse(fs.readFileSync(at("credentials.json"), "utf8"));
      throw Object.assign(new Error("EIO: i/o error"), { code: "EIO" }); // else it is written in place
    });
    const env = { X_API_KEY: KEY };
    assert.throws(() => removeProvider("x", { home, shell: {}, env, providers, typed: new Set() }), /EIO/);
    assert.deepEqual(without, { OTHER_API_KEY: "other" }, "the key was gone at that moment");
    assert.deepEqual(JSON.parse(fs.readFileSync(at("credentials.json"), "utf8")), saved);
    assert.deepEqual([env, providers], [{ X_API_KEY: KEY }, { x: own() }]);
  });

  test("a default that another pure picks meanwhile stays", (t) => {
    const home = tmp();
    const file = path.join(home, "config.json");
    const [x, y] = [own(), own({ keyEnv: "Y_API_KEY" })];
    fs.writeFileSync(file, JSON.stringify({ provider: "x", model: "m1", providers: { x, y } }));
    const { fsyncSync } = fs;
    let others = 1;
    // While the new settings go to the disk, the other pure changes the old ones.
    t.mock.method(fs, "fsyncSync", (fd) => {
      fsyncSync(fd);
      if (others-- > 0) fs.writeFileSync(file, JSON.stringify({ provider: "y", model: "m2", providers: { x, y } }));
    });
    removeProvider("x", { home, shell: {}, env: {}, providers: { x, y }, typed: new Set() });
    assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), { provider: "y", model: "m2", providers: { y } });
  });

  test("not while a task runs", async () => {
    api.reply = toolThenDone({ id: "t1", name: "write", input: { path: "x.txt", content: "x" } });
    const c = await client(["-C", tmp()]);
    c.send({ type: "prompt", content: "go" });
    await c.event("approval_request");
    assert.equal((await c.ask({ type: "remove_provider", name: "anthropic" })).message, "busy");
    c.send({ type: "approve", id: "t1", allow: false });
    await c.event("done");
    await c.close();
  });
});
