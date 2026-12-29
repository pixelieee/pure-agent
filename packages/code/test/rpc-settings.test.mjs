// The user's settings over --rpc (modes/rpc-settings.ts): what the next start uses and why, and changing single fields.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { client, tmp } from "./cli-harness.mjs";

/** A home and a project with these settings files, and a client in them. */
async function open({ user, project, env = {}, args = [] } = {}) {
  const [home, cwd] = [tmp(), tmp()];
  const [file, theirs] = [path.join(home, "config.json"), path.join(cwd, ".pure", "config.json")];
  const write = (f, v) => (fs.mkdirSync(path.dirname(f), { recursive: true }), fs.writeFileSync(f, typeof v === "string" ? v : JSON.stringify(v)));
  if (user !== undefined) write(file, user);
  if (project !== undefined) write(theirs, project);
  const c = await client(["-C", cwd, ...args], { PURE_HOME: home, PURE_EFFORT: "", PURE_THINKING: "", ...env });
  return {
    c,
    home,
    cwd,
    file,
    theirs,
    read: () => JSON.parse(fs.readFileSync(file, "utf8")),
    get: async () => (await c.ask({ type: "settings" })).settings,
    save: (settings) => c.ask({ type: "save_settings", settings }),
  };
}

describe("--rpc settings", () => {
  test("without files: pure's own values, all by default", async () => {
    const { c, file, theirs } = await open();
    const line = await c.ask({ type: "settings" });
    assert.deepEqual([line.type, line.file, line.projectFile, line.problems], ["settings", file, theirs, []]);
    const { model, shell, ...rest } = line.settings;
    assert.deepEqual([model.source, shell.source], ["default", "default"]);
    assert.ok(model.value && shell.value);
    const d = (value) => ({ value, source: "default" });
    assert.deepEqual(rest, {
      provider: d("anthropic"),
      effort: d("high"),
      mode: d("ask"),
      thinking: d("full"),
      toolOutput: d("brief"),
      "compaction.auto": d(true),
      "compaction.reserveTokens": d(null),
      repeatGuard: d({ notices: [3, 5, 8, 12], stopAt: 13, exempt: [], resetAfter: [] }),
      protectedPaths: d([]),
      "swarm.workers": d(4),
      "swarm.tokens": d(null),
      memory: d(true),
      narrate: d(false),
    });
    await c.close();
  });

  test("the value in effect, where it comes from, and the user's own beside it", async () => {
    const { c, get, theirs } = await open({
      user: {
        provider: "anthropic",
        model: "claude-u",
        effort: "low",
        mode: "auto",
        thinking: "hide",
        toolOutput: "full",
        compaction: { auto: false, reserveTokens: 5000 },
        repeatGuard: { stopAt: 20 },
        swarm: { workers: 2 },
        shell: "bash",
      },
      project: { model: "claude-p", mode: "plan", compaction: { reserveTokens: 6000 }, swarm: { workers: 16 }, repeatGuard: false },
      env: { PURE_EFFORT: "max", PURE_THINKING: "show" },
    });
    const s = await get();
    assert.deepEqual(s.provider, { value: "anthropic", source: "user", user: "anthropic" });
    assert.deepEqual(s.model, { value: "claude-p", source: "project", user: "claude-u" });
    assert.deepEqual(s.effort, { value: "max", source: "environment", variable: "PURE_EFFORT", user: "low" });
    assert.deepEqual(s.mode, { value: "plan", source: "project", user: "auto" });
    assert.deepEqual(s.thinking, { value: "full", source: "environment", variable: "PURE_THINKING", user: "hide" });
    assert.deepEqual(s.toolOutput, { value: "full", source: "user", user: "full" });
    // The project's `compaction` takes the place of the user's as a whole.
    assert.deepEqual(s["compaction.auto"], { value: true, source: "project", user: false });
    assert.deepEqual(s["compaction.reserveTokens"], { value: 6000, source: "project", user: 5000 });
    assert.deepEqual(s.repeatGuard, { value: false, source: "project", user: { stopAt: 20 } });
    assert.deepEqual(s["swarm.workers"], { value: 2, source: "user", user: 2 }, "a project cannot set it");
    assert.deepEqual(s.shell, { value: "bash", source: "user", user: "bash" });
    const { problems } = await c.ask({ type: "settings" });
    assert.equal(problems.length, 1);
    assert.ok(problems[0].startsWith(`${theirs}: "swarm" is only read from`));
    await c.close();
  });

  test("a project's mode that is not stricter than the user's is no value, and among the problems", async () => {
    const { c, get, theirs } = await open({ project: { mode: "auto" } });
    assert.deepEqual((await get()).mode, { value: "ask", source: "default" });
    assert.deepEqual((await c.ask({ type: "settings" })).problems, [`${theirs}: "mode" can only be stricter than yours (ask), ignored`]);
    await c.close();
  });

  test("provider and model: the environment, a key that is missing, and nothing set up", async () => {
    const saved = { provider: "openai", model: "gpt-u" };
    const named = await open({ user: saved, env: { PURE_MODEL: "claude-e", PURE_PROVIDER: "anthropic" } });
    let s = await named.get();
    assert.deepEqual(s.provider, { value: "anthropic", source: "environment", variable: "PURE_PROVIDER", user: "openai" });
    assert.deepEqual(s.model, { value: "claude-e", source: "environment", variable: "PURE_MODEL", user: "gpt-u" });
    await named.c.close();

    const keyless = await open({ user: saved, env: { ANTHROPIC_MODEL: "claude-e" } }); // no OPENAI_API_KEY: nothing in its place
    s = await keyless.get();
    assert.deepEqual(s.provider, { value: null, source: "default", user: "openai" });
    assert.deepEqual(s.model, { value: null, source: "default", user: "gpt-u" });
    assert.deepEqual((await keyless.c.ask({ type: "settings" })).problems, ['the saved provider "openai" can\'t be used: OPENAI_API_KEY is not set']);
    await keyless.c.close();

    const bare = { ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "", ANTHROPIC_CONFIG_DIR: tmp(), ANTHROPIC_BASE_URL: "" };
    const nothing = await open({ env: bare });
    assert.equal(nothing.c.ready.needsSetup, true);
    s = await nothing.get();
    assert.deepEqual([s.provider, s.model], Array(2).fill({ value: null, source: "default" }));
    // A key for this process only: the next start does not have it.
    await nothing.c.ask({ type: "setup", provider: "openai", key: "sk-typed", save: false });
    assert.equal((await nothing.c.ask({ type: "state" })).provider, "openai");
    assert.equal((await nothing.get()).provider.value, null);
    await nothing.c.close();
  });

  test("save_settings changes the fields it names, keeps every other one, and this process stays as it is", async () => {
    const hooks = { Stop: [] };
    const { c, read, save, get } = await open({
      user: { model: "claude-u", future: { a: 1 }, theme: 7, hooks, compaction: { reserveTokens: 5000 }, swarm: { tokens: 9 } },
      args: ["-e", "low"],
    });
    const reply = await save({
      mode: "auto",
      effort: "max",
      "compaction.auto": false,
      "swarm.workers": 8,
      "swarm.tokens": null,
      protectedPaths: ["Makefile"],
    });
    assert.deepEqual([reply.type, reply.settings.mode], ["settings", { value: "auto", source: "user", user: "auto" }]);
    assert.deepEqual(read(), {
      model: "claude-u",
      future: { a: 1 },
      theme: 7,
      hooks,
      compaction: { reserveTokens: 5000, auto: false },
      swarm: { workers: 8 },
      mode: "auto",
      effort: "max",
      protectedPaths: ["Makefile"],
    });
    const state = await c.ask({ type: "state" });
    assert.deepEqual([state.mode, state.effort], ["ask", "low"], "a saved mode lets nothing run in a process that is there");
    // null: back to the default, and no empty object is left behind.
    await save({ mode: null, repeatGuard: false, "swarm.workers": null });
    assert.deepEqual([read().mode, "swarm" in read(), (await get()).repeatGuard.value], [undefined, false, false]);
    await save({ repeatGuard: null });
    assert.equal((await get()).repeatGuard.source, "default");
    await c.close();
  });

  test("a bad value, an unknown field or half of a model is refused, and nothing is saved", async () => {
    const local = { api: "chat", baseURL: "http://localhost:1/private" };
    const user = { provider: "anthropic", model: "claude-u", providers: { local, ready: { ...local, model: "m" } }, swarm: { workers: 2, x: 1 } };
    const { c, read, save } = await open({ user });
    for (const [settings, why] of [
      [undefined, /needs an object "settings"/],
      [{}, /needs an object "settings"/],
      [["mode"], /needs an object "settings"/],
      [{ mode: "yolo" }, /^bad value for "mode"$/],
      [{ toolOutput: "full", mode: "yolo" }, /^bad value for "mode"$/],
      [{ "swarm.tokens": 0 }, /^bad value for "swarm\.tokens"$/],
      [{ "swarm.workers": 3 }, /^"swarm" in .*config\.json has a bad value besides "workers"/],
      [{ protectedPaths: ["a/b"] }, /^bad value for "protectedPaths"$/],
      [{ shell: " " }, /^bad value for "shell"$/],
      [{ effort: "huge" }, /^effort in the config file must be one of/],
      [{ shell: path.join("tools", "bash") }, /^"shell" is a full path/],
      [{ shell: path.join(tmp(), "bash") }, /^"shell": there is no program at /],
      [{ shell: "no-such-shell" }, /^"shell": there is no program no-such-shell on PATH$/],
      [{ repeatGuard: { notices: [5, 3] } }, /ascending order/],
      [{ hooks: {} }, /^no setting "hooks" to save here/],
      [{ providers: {} }, /^no setting "providers" to save here/],
      [{ "compaction.x": 1 }, /^no setting "compaction\.x"/],
      [{ constructor: 1 }, /^no setting "constructor"/],
      [{ provider: "ready" }, /needs its "model" too/],
      [{ provider: "gone", model: "m" }, /^there is no provider gone/],
      [{ provider: "local", model: null }, /^local has no default model/],
    ]) {
      const { type, message } = await save(settings);
      assert.equal(type, "error", JSON.stringify(settings));
      assert.match(message, why);
      assert.deepEqual(read(), user);
    }
    const { settings } = await save({ provider: "ready", model: null });
    assert.deepEqual([settings.provider.value, settings.model], ["ready", { value: "m", source: "default" }]);
    assert.equal("model" in read(), false);
    await c.close();
    assert.doesNotMatch(c.output(), /private/, "no base URL is shown");
  });

  test("save_settings refuses what the next start would stop at; what it takes starts", async () => {
    const cases = [
      [{ provider: "openai-compatible", model: "m" }, { OPENAI_API_KEY: "sk-test" }, /can't be used: OPENAI_BASE_URL is not set$/],
      [{ model: "openai/gpt-x" }, {}, /OPENAI_API_KEY is not set$/],
      [{ model: "openai/gpt-x" }, { PURE_PROVIDER: "anthropic", PURE_MODEL: "claude-e" }, /OPENAI_API_KEY is not set$/],
      [{ provider: "openai", model: "gpt-x" }, { OPENAI_API_KEY: "sk-test" }],
      [{ provider: "openai", model: "gpt-x" }, {}, /can't be used: OPENAI_API_KEY is not set; save its key first, with setup$/],
      [{ model: "openai/gpt-x" }, { OPENAI_API_KEY: "sk-test" }],
      [
        { provider: "openai-compatible", model: "m" },
        { OPENAI_API_KEY: "sk-test", OPENAI_BASE_URL: "http://localhost:1" },
      ],
      [{ effort: "max", repeatGuard: { notices: [2, 4], stopAt: 5 }, shell: process.execPath }, {}],
    ];
    await Promise.all(
      cases.map(async ([settings, env, why]) => {
        const { c, home, file, save } = await open({ env });
        const reply = await save(settings);
        await c.close();
        if (why) {
          assert.match(reply.message, why);
          return assert.equal(fs.existsSync(file), false);
        }
        assert.deepEqual([reply.type, reply.problems], ["settings", []], JSON.stringify(settings));
        const again = await client([], { PURE_HOME: home, PURE_EFFORT: "", ...env });
        assert.equal(again.ready.type, "ready");
        await again.close();
      }),
    );
  });

  test("a project's model that can't be used here is among the problems, and the user's is saved", async () => {
    const { c, save, read } = await open({ project: { model: "openai/gpt-x" }, args: ["--provider", "anthropic"] });
    const reply = await save({ model: "claude-v" });
    assert.match(reply.problems.join(), /^the model "openai\/gpt-x" of .* is not used: OPENAI_API_KEY is not set$/);
    assert.equal(read().model, "claude-v");
    assert.deepEqual(reply.settings.model, { value: "claude-v", source: "user", user: "claude-v" });
    await c.close();
  });

  test("settings says at which values the next start would stop", async () => {
    for (const [user, why, args] of [
      [{ effort: "huge" }, /^effort in the config file must be one of/, ["-e", "low"]],
      [{ model: "openai/gpt-x" }, /^the saved model "openai\/gpt-x" can't be used: OPENAI_API_KEY is not set$/, ["--provider", "anthropic"]],
    ]) {
      const { c } = await open({ user, args });
      const { problems } = await c.ask({ type: "settings" });
      assert.equal(problems.length, 1);
      assert.match(problems[0], why);
      await c.close();
    }
    const { c, file } = await open();
    fs.writeFileSync(file, JSON.stringify({ repeatGuard: { notices: [5, 3] } }));
    assert.match((await c.ask({ type: "settings" })).problems.join(), /ascending order/);
    await c.close();
  });

  test("a provider that the model names has the model's source, and its variable any case on Windows", async () => {
    const keyEnv = process.platform === "win32" ? "my_loc_key" : "MY_LOC_KEY";
    const loc = { api: "chat", baseURL: "http://localhost:1/private", keyEnv, model: "m" };
    for (const [user, source] of [
      [{ model: "loc/u" }, "user"],
      [{ provider: "loc", model: "u" }, "user"],
    ]) {
      const { c, get } = await open({ user: { ...user, providers: { loc } }, env: { MY_LOC_KEY: "k" } });
      const { provider, model } = await get();
      assert.deepEqual([provider.value, provider.source, model.value, model.source], ["loc", source, "u", "user"]);
      assert.equal((await c.ask({ type: "state" })).provider, "loc");
      await c.close();
    }
  });

  test("a file with a byte order mark is read and saved like any other", async () => {
    const { c, get, save, read } = await open({ user: `\ufeff${JSON.stringify({ mode: "plan" })}` });
    assert.equal((await get()).mode.value, "plan");
    await save({ effort: "low" });
    assert.deepEqual(read(), { mode: "plan", effort: "low" });
    await c.close();
  });

  test("a damaged file is reported, and never written over", async () => {
    for (const text of ['{"model":"claude-u",', "[]", ""]) {
      const { c, file, save } = await open({ user: text });
      assert.match(
        (await c.ask({ type: "settings" })).problems.join(),
        /config\.json (is not valid JSON \(line 1, column \d+\)|should hold a JSON object); it is ignored/,
      );
      const { type, message } = await save({ mode: "plan" });
      assert.equal(type, "error");
      assert.match(message, /config\.json does not hold a JSON object; nothing was saved/);
      assert.equal(fs.readFileSync(file, "utf8"), text);
      await c.close();
    }
  });

  test("a saved v0.1.0 provider with a legacy keyEnv starts and reports ready in RPC settings (#228)", async () => {
    const [home, cwd] = [tmp(), tmp()];
    const relay = { api: "chat", baseURL: "http://localhost:1/private", keyEnv: "RELAY_KEY", model: "m" };
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ provider: "relay", model: "m", providers: { relay } }));
    fs.writeFileSync(path.join(home, "credentials.json"), JSON.stringify({ RELAY_KEY: "legacy-rpc-key" }));
    const c = await client(["-C", cwd], { PURE_HOME: home, PURE_EFFORT: "", PURE_THINKING: "", RELAY_KEY: "" });
    try {
      assert.equal(c.ready.needsSetup, undefined);
      const state = await c.ask({ type: "state" });
      assert.equal(state.provider, "relay");
      const reply = await c.ask({ type: "settings" });
      assert.deepEqual(reply.problems, []);
      assert.deepEqual(reply.settings.provider, { value: "relay", source: "user", user: "relay" });
      assert.deepEqual(reply.settings.model, { value: "m", source: "user", user: "m" });
    } finally {
      await c.close();
    }
  });
});
