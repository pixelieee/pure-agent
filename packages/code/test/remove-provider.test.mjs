// Forgetting a provider: config/remove-provider.ts through the `remove_provider` request of `pure --rpc`.
// What is used after it: remove-provider-next.test.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { removeProvider } from "../dist/config/remove-provider.js";
import { api, client, tmp, toolThenDone } from "./cli-harness.mjs";
import { KEY, own, start, URL_X } from "./remove-provider-harness.mjs";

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
