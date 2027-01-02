// Which provider and model are in use after one is removed: session/setup-provider.ts through `pure --rpc`.
// A file of its own, as each test starts pure and a test file may take a minute at most.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { KEY, own, start, URL_X } from "./remove-provider-harness.mjs";

describe("--rpc: what is used after a provider is removed", () => {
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
});
