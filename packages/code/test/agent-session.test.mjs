// AgentSession, the facade every mode drives: tasks, saving, switching models, resuming. A fake provider, a temp store.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { Agent, fromJSONL, toJSONL } from "@pure-agent/core";
import { stubServer } from "../../../test/helpers.mjs";
import { runCommand } from "../dist/commands/index.js";
import { applyProviderSetup, useProvider } from "../dist/session/setup-provider.js";
import { runJson } from "../dist/modes/json.js";
import { AgentSession } from "../dist/session/agent-session.js";
import { cacheKey } from "../dist/session/model-cache.js";
import { SessionStore } from "../dist/session/store.js";
import { Swarm } from "../dist/session/swarm.js";
import { swarmTools } from "../dist/session/swarm-tools.js";

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-session-")));

/** A provider that answers every turn with "ok <model>", and records the requests. */
function fakeProvider(name = "fake") {
  const requests = [];
  return {
    name,
    requests,
    async sample(req) {
      requests.push({ ...req, messages: structuredClone(req.messages) });
      return {
        id: "m",
        type: "message",
        role: "assistant",
        model: req.model,
        content: [{ type: "text", text: `ok ${req.model}` }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 1, output_tokens: 1 },
      };
    },
  };
}

function make(extra = {}) {
  const cwd = tmp();
  const api = fakeProvider();
  const session = new AgentSession({
    agent: { cwd, tools: [] },
    provider: "openai",
    api,
    providerWhy: "test",
    model: "m1",
    effort: "high",
    compat: false,
    env: {},
    store: new SessionStore(tmp(), cwd),
    ...extra,
  });
  return { session, api, cwd };
}

describe("AgentSession", () => {
  test("stats: compactions and sub-agents cost tokens too; turns and context are the conversation's", () => {
    const usage = (n) => ({ inputTokens: n, outputTokens: n, cacheReadTokens: n, cacheWriteTokens: n });
    const message = {
      role: "assistant",
      content: [{ type: "text", text: "ok" }],
      stop_reason: "end_turn",
      usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 1, cache_creation_input_tokens: 1 },
    };
    const log = [
      { type: "user", content: "go" },
      { type: "model_response", message },
      { type: "compaction", ok: false, trigger: "manual", error: "no", usage: usage(10) },
      {
        type: "done",
        result: "ok",
        stopReason: "end_turn",
        turns: 1,
        usage: usage(111),
        children: [{ path: "a", stopReason: "end_turn", usage: usage(100) }],
      },
    ];
    const { session } = make({ resume: { log } });
    assert.deepEqual(session.stats(), { tasks: 1, turns: 1, context: 4, input: 333, output: 111, cacheRead: 111 });
  });

  test("/btw: answered on the conversation, counted for /status, never saved", async () => {
    const { session, api } = make();
    session.newSession();
    await session.stream("first task").result;
    session.save();
    const file = session.store.file(session.id);
    const saved = fs.readFileSync(file, "utf8");
    const { runCommand } = await import("../dist/commands/index.js");
    const lines = [];
    const notes = [];
    const out = { print: (...l) => lines.push(...l), note: (t) => notes.push(t) };
    const ctx = { session, opt: {}, env: {}, config: {}, compat: false, credentials: true, mcp: { set: { defs: [] } }, allowed: new Set() };
    await runCommand(ctx, out, "btw", "");
    assert.match(notes[0], /^\/btw <question>/, "nothing asked yet: how to use it");
    await runCommand(ctx, out, "btw", "what did I ask first?");
    assert.deepEqual(lines, ["ok m1"]);
    const side = api.requests.at(-1);
    const [notice, question] = side.messages.at(-1).content;
    assert.match(notice.text, /^<notice source="btw">\nThe user asked a side question/);
    assert.equal(question.text, "what did I ask first?");
    assert.equal(JSON.stringify(side.messages.slice(0, -1)), JSON.stringify(session.agent.history));
    assert.equal(fs.readFileSync(file, "utf8"), saved, "the session file is unchanged");
    assert.equal(session.side.stats.count, 1);
    await runCommand(ctx, out, "btw", "");
    assert.deepEqual(
      lines.slice(1).map((l) => l.replace(/\x1b\[\d+m/g, "")),
      ["btw · what did I ask first?", "ok m1"],
    );
    assert.equal(session.side.stats.count, 1, "a bare /btw shows the last answer without asking again");
    const status = [];
    await runCommand(ctx, { print: (...l) => status.push(...l), note: () => {} }, "status", "");
    assert.match(status.join("\n").replace(/\x1b\[\d+m/g, ""), /btw\s+1 question · \d+ in · 1 out/);
  });

  test("/compact: the window comes from the model list, the summary replaces the earlier part, and it is saved", async () => {
    const requests = [];
    const api = {
      name: "fake",
      async listModels() {
        return [{ id: "m1", contextWindow: 50_000 }];
      },
      async sample(req) {
        requests.push({ maxTokens: req.maxTokens, last: JSON.stringify(req.messages.at(-1)), first: JSON.stringify(req.messages[0]) });
        const summary = /compact the conversation so far/i.test(requests.at(-1).last);
        return {
          id: "m",
          type: "message",
          role: "assistant",
          model: req.model,
          content: [{ type: "text", text: summary ? "## Goal\nSUMMARY\n## Progress\n## Next Steps" : "y".repeat(4000) }],
          stop_reason: "end_turn",
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    };
    const { session } = make({ api });
    await assert.rejects(session.compact(), /nothing to compact yet/);
    await session.models();
    session.newSession();
    await session.agent.run("one");
    await session.agent.run("two");
    assert.ok(requests[0].maxTokens < 50_000, "the output cap fits the 50k window");
    const rec = await session.compact("  the file names  ");
    assert.equal(rec.ok, true);
    assert.equal(rec.instructions, "the file names");
    assert.ok(requests.at(-1).last.includes("<user_focus>\\nthe file names\\n</user_focus>"), "the focus, quoted");
    assert.ok(
      session.store.load(session.id).some((e) => e.type === "compaction" && e.ok),
      "saved",
    );
    await session.agent.run("three");
    assert.match(requests.at(-1).first, /SUMMARY/);
  });

  test("/rename: the name replaces the first prompt in the list and survives later saves", async () => {
    const { session } = make();
    session.newSession();
    assert.equal(session.rename("内存排查"), true, "before the first save, it waits");
    await session.agent.run("查一下这台电脑的内存情况");
    session.save();
    assert.equal(session.store.list()[0].title, "内存排查");
    await session.agent.run("再看看磁盘");
    session.save();
    assert.equal(session.store.list()[0].title, "内存排查", "kept, not the first prompt again");
    session.rename("内存和磁盘");
    assert.equal(session.store.list()[0].title, "内存和磁盘", "a saved session is renamed at once");
    await session.reset();
    await session.agent.run("你好");
    session.save();
    assert.deepEqual(
      session.store
        .list()
        .map((m) => m.title)
        .sort(),
      ["你好", "内存和磁盘"],
      "a new session has its own title",
    );
    const file = make({ file: path.join(tmp(), "s.jsonl") });
    assert.equal(file.session.rename("x"), false, "--session files have no name");
  });

  test("/model <custom>/<id> switches to a provider from the settings; its list joins the picker's", async () => {
    const providers = {
      local: { api: "chat", baseURL: "http://127.0.0.1:9/v1", model: "qwen3" },
      keyed: { api: "chat", baseURL: "http://127.0.0.1:9/v1", keyEnv: "NOT_SET_KEY" },
    };
    const { session } = make({ providers });
    session.switchModel("local/qwen3");
    assert.equal(session.providerName, "local");
    assert.equal(session.label, "local/qwen3");
    assert.throws(() => session.switchModel("keyed/x"), /keyed provider can.t be used: NOT_SET_KEY is not set/);
  });

  test("a session learns the model's window by itself, so that it compacts in every mode", async () => {
    const file = path.join(tmp(), "models.json");
    let asked = 0;
    const api = fakeProvider();
    const { sample } = api;
    let input = 1_000;
    api.sample = async (req) => ({ ...(await sample(req)), usage: { input_tokens: input, output_tokens: 1 } });
    api.listModels = async () => (asked++, [{ id: "m1", contextWindow: 40_000 }]);
    const run = async (s, text) => {
      for await (const _ of s.stream(text));
    };
    const first = make({ api, modelCache: file }).session;
    await run(first, "short");
    assert.equal(asked, 0, "a short conversation needs no list");
    input = 30_000;
    await run(first, "one"); // asked for after its response
    await run(first, "two");
    assert.equal(asked, 1);
    assert.deepEqual(
      first.agent.log.filter((e) => e.type === "compaction").map((e) => e.trigger),
      ["auto"],
    );
    // The next run has the list from the start, and asks once whether it still holds.
    api.listModels = async () => (asked++, [{ id: "m1", contextWindow: 50_000 }]);
    const { session } = make({ api, modelCache: file });
    assert.equal(session.modelInfo().contextWindow, 40_000);
    await run(session, "one");
    assert.ok(api.requests.at(-1).maxTokens < 40_000);
    assert.equal(session.modelInfo().contextWindow, 50_000);
    // Once, not at every task, also for a model that the list does not have.
    session.switchModel("m2");
    await run(session, "two");
    await run(session, "three");
    assert.equal(asked, 2);
  });

  test("a kept window that is too small is asked for when a compaction starts, however short the conversation is", async () => {
    const file = path.join(tmp(), "models.json");
    const api = fakeProvider();
    const { sample } = api;
    api.sample = async (req) => ({ ...(await sample(req)), usage: { input_tokens: 15_800, output_tokens: 1 } });
    api.listModels = async () => [{ id: "m1", contextWindow: 32_000 }];
    await make({ api, modelCache: file }).session.models();
    let asked = 0;
    api.listModels = async () => (asked++, [{ id: "m1", contextWindow: 200_000 }]);
    const { session } = make({ api, modelCache: file });
    for await (const _ of session.stream("one"));
    assert.equal(asked, 0);
    for await (const _ of session.stream("two"));
    assert.deepEqual([asked, session.modelInfo().contextWindow], [1, 200_000]);
  });

  test("a list file of another shape does no harm, and what can be read of it counts", () => {
    const file = path.join(tmp(), "models.json");
    const rows = [null, 7, { id: "m2" }, { id: "m1", provider: "openai", name: 3, contextWindow: "big", efforts: 5 }];
    const key = cacheKey("openai", {});
    for (const lists of [null, [], { [key]: { id: "m1" } }, { [key]: rows }]) {
      fs.writeFileSync(file, JSON.stringify(lists));
      const { session } = make({ modelCache: file });
      assert.equal(session.effortUsed, "high");
      assert.equal(session.modelInfo()?.contextWindow, undefined);
      assert.equal(session.modelInfo()?.id, lists?.[key] === rows ? "m1" : undefined);
    }
  });

  test("writing the list file removes what a killed pure left beside it", async () => {
    const dir = tmp();
    const file = path.join(dir, "models.json");
    const left = `${file}.4242-0123abcd.tmp`;
    fs.writeFileSync(left, "[");
    fs.utimesSync(left, 0, 0);
    const api = fakeProvider();
    api.listModels = async () => [{ id: "m1", contextWindow: 32_000 }];
    await make({ api, modelCache: file }).session.models();
    assert.deepEqual(fs.readdirSync(dir), ["models.json"]);
  });

  test("a sub-agent's large conversation counts too", async () => {
    let asked = 0;
    const api = fakeProvider();
    const { sample } = api;
    api.sample = async (req) => {
      const m = await sample(req);
      if (req.system.includes("helper")) return { ...m, usage: { input_tokens: 30_000, output_tokens: 1 } };
      if (req.messages.length > 1) return m;
      return { ...m, content: [{ type: "tool_use", id: "t1", name: "help", input: { task: "look" } }], stop_reason: "tool_use" };
    };
    api.listModels = async () => (asked++, [{ id: "m1", contextWindow: 40_000 }]);
    const help = new Agent({ name: "help", provider: api, model: "m1", tools: [], system: "a helper" }).asTool({
      name: "help",
      description: "helps",
    });
    const { session } = make({ api, agent: { cwd: tmp(), tools: [help] } });
    for await (const _ of session.stream("go"));
    assert.equal(asked, 1);
    assert.equal(session.modelInfo().contextWindow, 40_000);
  });

  test("a swarm's worker reads the kept lists and writes none", async () => {
    const file = path.join(tmp(), "models.json");
    const api = fakeProvider();
    const list = (contextWindow) => (api.listModels = async () => [{ id: "m1", contextWindow }]);
    list(1000);
    await make({ api, modelCache: file }).session.models();
    const kept = fs.readFileSync(file, "utf8");
    list(2000);
    const { session } = make({ api, modelCache: file, worker: true });
    assert.equal(session.modelInfo().contextWindow, 1000);
    await session.models();
    session.forgetModels("openai", true);
    await session.models();
    assert.equal(fs.readFileSync(file, "utf8"), kept);
  });

  test("a provider's new address: what was known of its models is not of it, but the last run's list there is", async () => {
    const file = path.join(tmp(), "models.json");
    const env = {};
    const api = { ...fakeProvider(), listModels: async () => [{ id: "m1", contextWindow: 1000, efforts: ["low"] }] };
    const { session } = make({ api, env, modelCache: file });
    await session.models();
    assert.deepEqual([session.modelInfo().contextWindow, session.effortUsed], [1000, "low"]);
    env.OPENAI_BASE_URL = "https://other.example/v1";
    session.forgetModels("openai", true);
    assert.deepEqual([session.modelInfo(), session.effortUsed], [undefined, "high"]);
    delete env.OPENAI_BASE_URL;
    session.forgetModels("openai", true);
    assert.equal(session.modelInfo().contextWindow, 1000);
  });

  test("a session-only provider's models stay in memory until setup is saved (#228)", async () => {
    const file = path.join(tmp(), "models.json");
    const api = { ...fakeProvider(), listModels: async () => [{ id: "private-model" }] };
    const { session } = make({ api, modelCache: file });
    session.forgetModels("openai", false);
    assert.deepEqual(
      (await session.models()).map((m) => m.id),
      ["private-model"],
    );
    assert.equal(fs.existsSync(file), false);
    session.forgetModels("openai", true);
    await session.models();
    assert.ok(fs.existsSync(file));
  });

  test("/model and /effort stay in memory while a provider is temporary, and save again once it is saved (#228)", async (t) => {
    const home = tmp();
    const before = process.env.PURE_HOME;
    process.env.PURE_HOME = home;
    t.after(() => {
      if (before === undefined) delete process.env.PURE_HOME;
      else process.env.PURE_HOME = before;
    });
    const read = () => JSON.parse(fs.readFileSync(path.join(home, "config.json"), "utf8"));
    const out = { print() {}, note() {} };
    for (const [name, first, last] of [
      ["openai", { builtin: true, key: "typed" }, { builtin: true, baseURL: "https://b.example/v1" }],
      ["local", { api: "chat", baseURL: "http://localhost:1/v1" }, {}], // no key at all
      ["keyed", { api: "chat", baseURL: "http://localhost:1/v1" }, { key: "typed" }],
    ]) {
      fs.writeFileSync(path.join(home, "config.json"), "{}");
      const env = { OPENAI_API_KEY: "original" };
      const { session } = make({ env, providers: {} });
      const deps = {
        home,
        shell: { ...env },
        env,
        providers: session.providers,
        typed: new Set(),
        forgetModels: (provider, save) => session.forgetModels(provider, save),
        useProvider: () => ({ lines: [], pick: false }),
      };
      applyProviderSetup({ name, builtin: false, ...first, save: false }, deps);
      await runCommand({ session }, out, "model", "m2");
      await runCommand({ session }, out, "effort", "low");
      assert.deepEqual([session.model, session.effort, read()], ["m2", "low", {}], name);
      applyProviderSetup({ name, builtin: false, ...last, save: true }, deps);
      await runCommand({ session }, out, "model", "m3");
      await runCommand({ session }, out, "effort", "high");
      assert.deepEqual([read().model, read().effort], ["m3", "high"], name);
    }
  });

  test("no list is cached while a provider is temporary: another may have used its key (#228)", async (t) => {
    const stub = await stubServer(() => ({ body: { data: [{ id: "private-model" }] } }));
    t.after(() => stub.close());
    const file = path.join(tmp(), "models.json");
    const relay = { api: "chat", baseURL: stub.url, keyEnv: "OPENAI_API_KEY" };
    const { session } = make({ env: { OPENAI_API_KEY: "typed", OPENAI_BASE_URL: stub.url }, providers: { relay }, modelCache: file });
    session.forgetModels("openai", false);
    assert.ok((await session.models()).some((m) => m.provider === "relay"));
    assert.equal(fs.existsSync(file), false);
  });

  test("a late model list cannot replace the refreshed catalog, model info or disk cache (#228)", async () => {
    const file = path.join(tmp(), "models.json");
    const { session, api } = make({ modelCache: file });
    let finish;
    api.listModels = () => new Promise((resolve) => (finish = resolve));
    const pending = session.models();
    session.forgetModels("openai", true);
    api.listModels = async () => [{ id: "m1", contextWindow: 50000 }];
    const current = await session.models();
    const saved = fs.readFileSync(file, "utf8");
    finish([{ id: "m1", contextWindow: 1000 }]);
    assert.deepEqual(await pending, current, "whoever asked first gets the new list, not an empty one");
    assert.equal(session.modelInfo().contextWindow, 50000);
    assert.deepEqual(await session.models(), current);
    assert.equal(fs.readFileSync(file, "utf8"), saved);
  });

  test("modelsOf waits for a provider that the cached lists do not have, also when it is set up again meanwhile (#227)", async (t) => {
    let answer;
    let asked;
    const stub = await stubServer(() => (asked(), new Promise((resolve) => (answer = (id) => resolve({ body: { data: [{ id }] } })))));
    t.after(() => stub.close());
    const nextRequest = () => new Promise((resolve) => (asked = resolve));
    const file = path.join(tmp(), "models.json");
    const api = fakeProvider();
    api.listModels = async () => [{ id: "m1" }];
    await make({ api, modelCache: file }).session.models(); // an earlier run: only openai's list is cached

    const providers = { relay: { api: "chat", baseURL: stub.url } };
    const { session } = make({ api, modelCache: file, providers });
    let request = nextRequest();
    const first = session.modelsOf("relay");
    await request;
    assert.deepEqual(
      (await session.models()).map((m) => m.id),
      ["m1"],
      "the cached list is there at once",
    );
    const late = answer;
    request = nextRequest();
    session.forgetModels("relay", true);
    const second = session.modelsOf("relay");
    await request;
    late("old");
    answer("qwen");
    for (const list of [await first, await second])
      assert.deepEqual(
        list.map((m) => `${m.provider}/${m.id}`),
        ["relay/qwen"],
      );
    assert.deepEqual(await session.modelsOf("nobody"), []);
  });

  test("model lists come from the last run's cache at once, and are refreshed in the background", async () => {
    const file = path.join(tmp(), "models.json");
    const listing = (ids, ms = 0) => {
      const api = fakeProvider();
      api.calls = 0;
      api.listModels = async () => (api.calls++, await new Promise((r) => setTimeout(r, ms)), ids.map((id) => ({ id })));
      return api;
    };
    // No cache yet: wait for the provider, then keep its list.
    const first = make({ api: listing(["m1", "m2"]), modelCache: file });
    assert.deepEqual(
      (await first.session.models()).map((m) => m.id),
      ["m1", "m2"],
    );
    assert.ok(fs.existsSync(file));
    assert.doesNotMatch(fs.readFileSync(file, "utf8"), /http/, "keys are names and hashes, no URLs");
    // Next run: the cached list at once, while a slow provider is asked again.
    const slow = listing(["m1", "m2", "m3"], 300);
    const second = make({ api: slow, modelCache: file });
    const t = Date.now();
    assert.deepEqual(
      (await second.session.models()).map((m) => m.id),
      ["m1", "m2"],
    );
    assert.ok(Date.now() - t < 200, "did not wait for the provider");
    assert.equal(slow.calls, 1, "asked again in the background");
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(
      (await second.session.models()).map((m) => m.id),
      ["m1", "m2", "m3"],
      "the fresh list once it is in",
    );
    // A provider that fails keeps its cached list.
    const broken = fakeProvider();
    broken.listModels = async () => {
      throw new Error("offline");
    };
    const third = make({ api: broken, modelCache: file });
    await third.session.models();
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(
      (await third.session.models()).map((m) => m.id),
      ["m1", "m2", "m3"],
    );
  });

  test("runs tasks on its agent and saves them to the store once it has an id", async () => {
    const { session, api } = make();
    assert.equal(session.label, "openai/m1");
    assert.equal(session.id, null);
    assert.equal(session.save(), false);
    session.newSession();
    assert.equal(session.save(), false, "an empty log is not written");
    const id = session.id;
    const r = await session.agent.run("hi");
    assert.equal(r.result, "ok m1");
    assert.equal(session.save(), true);
    const [meta] = session.store.list();
    assert.equal(meta.id, id);
    assert.equal(meta.model, "openai/m1");
    assert.equal(api.requests[0].effort, "high");
  });

  test("switching model or effort keeps the conversation and the provider", async () => {
    const { session, api } = make();
    await session.agent.run("one");
    session.switchModel("m2");
    assert.equal(session.label, "openai/m2");
    assert.equal(session.setEffort("low"), "low");
    await session.agent.run("two");
    const last = api.requests.at(-1);
    assert.equal(last.model, "m2");
    assert.equal(last.effort, "low");
    assert.equal(last.messages.length, 3); // one, ok m1, two
    assert.throws(() => session.switchModel("openai/"), /which model\?/);
    assert.throws(() => session.switchModel("openai-compatible/x"), /can.t be used: OPENAI_BASE_URL is not set/);
    assert.equal(session.providerName, "openai");
  });

  test("the effort sent is the nearest the model takes, also when the lists come after the switch (#257)", async () => {
    const { session, api } = make({ effort: "max" });
    let answer;
    api.listModels = () => new Promise((resolve) => (answer = resolve));
    const lists = session.models();
    session.switchModel("small");
    await session.stream("before the lists").result;
    assert.deepEqual([session.effortUsed, api.requests.at(-1).effort], ["max", "max"], "nothing says that it is not taken");
    answer([{ id: "small", efforts: ["low", "high"] }, { id: "large" }]);
    await lists;
    await session.stream("after them").result;
    assert.deepEqual([session.effortUsed, api.requests.at(-1).effort], ["high", "high"]);
    session.switchModel("large");
    await session.stream("another model").result;
    assert.deepEqual([session.effortUsed, api.requests.at(-1).effort], ["max", "max"], "the level asked for comes back");
    session.switchModel("small");
    await session.side.ask("a side question before the next task");
    assert.equal(api.requests.at(-1).effort, "high");
  });

  test("models() asks again when the current provider failed to answer, or was not asked (#257)", async (t) => {
    const stub = await stubServer(() => ({ body: { data: [{ id: "qwen" }] } }));
    t.after(() => stub.close());
    const { session, api } = make({ providers: { keyed: { api: "chat", baseURL: stub.url, keyEnv: "KEYED" } } });
    const ids = async () => (await session.models()).map((m) => `${m.provider}/${m.id}`);
    let calls = 0;
    api.listModels = async () => {
      if (++calls === 1) throw new Error("offline");
      return [{ id: "m1" }];
    };
    assert.deepEqual(await ids(), []);
    assert.deepEqual(await ids(), ["openai/m1"]);
    assert.deepEqual(await ids(), ["openai/m1"]);
    assert.equal(calls, 2, "an answer is kept");
    session.env.KEYED = "k"; // set after the lists were asked for
    session.switchModel("keyed/qwen");
    assert.deepEqual(await ids(), ["keyed/qwen", "openai/m1"]);
    await ids();
    assert.deepEqual([stub.requests.length, calls], [1, 2]);
  });

  test("models() asks only the provider that failed again: a slow one's answer still arrives (#257)", async (t) => {
    let answer;
    const answered = new Promise((resolve) => (answer = resolve));
    const stub = await stubServer(() => answered);
    t.after(() => stub.close());
    const { session, api } = make({ providers: { slow: { api: "chat", baseURL: stub.url } } });
    let calls = 0;
    api.listModels = async () => {
      calls++;
      throw new Error("offline");
    };
    t.mock.timers.enable({ apis: ["setTimeout"] }); // the wait for the slow one, up to 3 s
    const ask = async () => {
      const before = calls;
      const list = session.models();
      while (calls === before) await new Promise(setImmediate);
      await new Promise(setImmediate);
      t.mock.timers.tick(3000);
      return list;
    };
    for (let i = 0; i < 3; i++) assert.deepEqual(await ask(), []);
    assert.equal(calls, 3);
    answer({ body: { data: [{ id: "late" }] } });
    assert.deepEqual(
      (await session.modelsOf("slow")).map((m) => m.id),
      ["late"],
    );
    assert.equal(stub.requests.length, 1);
  });

  test("/btw before the first task sends an effort the model takes; during a task it leaves the agent alone (#257)", async () => {
    const { session, api } = make({ effort: "max", resume: { log: [{ type: "user", content: "earlier" }], id: "abc12345", created: 1 } });
    api.listModels = async () => [{ id: "m1", efforts: ["low", "high"] }];
    await session.models();
    await session.side.ask("what was this?");
    assert.equal(api.requests.at(-1).effort, "high");
    // The lists change what the model takes while a task runs: its agent stays, as its turns are in there.
    session.newSession();
    const { sample } = api;
    let release;
    let asked;
    const started = new Promise((resolve) => (asked = resolve));
    api.sample = (req) => (asked(), new Promise((resolve) => (release = resolve)).then(() => sample(req)));
    const run = session.stream("go");
    await started;
    const { agent } = session;
    api.sample = sample;
    session.forgetModels("openai", true);
    api.listModels = async () => [{ id: "m1", efforts: ["low"] }];
    await session.models();
    await session.side.ask("and this?");
    assert.equal(session.agent, agent);
    release();
    await run.result;
    await session.side.ask("and now?");
    assert.equal(api.requests.at(-1).effort, "low");
  });

  test("switching provider, or to a fresh one, keeps the notices waiting for the next turn (#202)", async () => {
    const chunk = (d, extra = {}) => ({ id: "c", object: "chat.completion.chunk", model: "m", choices: [{ index: 0, delta: d, ...extra }] });
    const stub = await stubServer(() => ({ sse: [chunk({ content: "ok" }), chunk({}, { finish_reason: "stop" }), "[DONE]"] }));
    try {
      const { session } = make({ providers: { local: { api: "chat", baseURL: stub.url } } });
      await session.agent.run("one");
      session.agent.notice("found by /review", "review");
      session.switchModel("local/qwen3");
      session.agent.notice("queued after the switch", "test");
      session.switchModel("local/qwen3-v2", true);
      await session.agent.run("two");
      const [req] = stub.requests;
      assert.equal(req.body.model, "qwen3-v2");
      const sent = JSON.stringify(req.body.messages);
      assert.match(sent, /<notice source=\\"review\\">\\nfound by \/review/, "queued before the provider switch");
      assert.match(sent, /<notice source=\\"test\\">\\nqueued after the switch/, "queued before the fresh rebuild");
      assert.match(sent, /"one"/, "the same conversation");
      session.switchModel("anthropic/claude-x");
      assert.equal(session.agent.provider.name, "anthropic", "not the previous provider");
    } finally {
      await stub.close();
    }
  });

  test("reset starts a new saved session; resume loads one and draws it once", async () => {
    const { session } = make();
    session.newSession();
    const first = session.id;
    await session.agent.run("remember me");
    session.save();
    await session.reset();
    assert.notEqual(session.id, first);
    assert.equal(session.agent.log.length, 0);
    await session.resume(session.store.find(first));
    assert.equal(session.id, first);
    assert.equal(session.agent.log[0].content, "remember me");
    assert.ok(session.replay().length > 0);
    assert.equal(session.replay(), undefined);
  });

  test("resume keeps unsaved turns through a busy save, a busy read and a writer rollback (#400)", async (t) => {
    const swarm = (dir, past) => ({ swarm: new Swarm({ dir, past }), tools: [] });
    const { session } = make({ swarm, resume: { id: "a", log: [{ type: "user", content: "first" }] } });
    const { id, agent, store } = session;
    store.save("other", agent.log, "m", 1);
    assert.ok(session.save());
    const [file, lock] = [store.file(id), path.join(store.dir, "a.lock.1")];
    const size = fs.statSync(file).size;
    await agent.run("unsaved");
    const local = toJSONL(agent.log);
    fs.writeFileSync(lock, "writer");
    session.notify = (note) => assert.match(note, /session a is busy/);
    const clock = t.mock.method(performance, "now", () => performance.now.mock.callCount() * 6000);
    await assert.rejects(session.resume(store.meta("other")), /cannot save the current session/);
    assert.equal(session.agent, agent);
    fs.unlinkSync(lock);
    t.mock.method(store, "check").mock.mockImplementationOnce((id) => {
      SessionStore.prototype.check.call(store, id);
      fs.writeFileSync(lock, "writer");
      fs.appendFileSync(file, toJSONL([...agent.log.slice(1), { type: "user", content: "uncommitted" }]));
    });
    session.startSwarm();
    await assert.rejects(session.resume(store.meta(id)), { code: "EBUSY" });
    assert.deepEqual([session.id, toJSONL(session.agent.log), session.swarm], [id, local, undefined]);
    assert.equal(session.startSwarm().closed, false);
    clock.mock.restore();
    t.mock.method(Atomics, "wait", () => (fs.truncateSync(file, size), fs.unlinkSync(lock)), { times: 1 });
    await session.resume(store.meta(id));
    assert.deepEqual([session.id, toJSONL(session.agent.log), toJSONL(store.load(id))], [id, local, local]);
  });

  test("resume keeps the validated continuation even if another writer shortens it (#400)", async (t) => {
    const log = ["base", "mine", "other"].map((content) => ({ type: "user", content }));
    const { session } = make({ resume: { id: "a", log: log.slice(0, 2) } });
    const { store, id } = session;
    const writer = new SessionStore(store.home, store.cwd);
    assert.ok(writer.save(id, log, "m", 1));
    t.mock.method(store, "loadContinuation", (...args) => {
      const saved = SessionStore.prototype.loadContinuation.call(store, ...args);
      assert.ok(writer.save(id, log.slice(0, 1), "m", 1));
      return saved;
    });
    await session.resume(store.meta(id));
    assert.deepEqual([session.agent.log, writer.load(id)], [log, log.slice(0, 1)]);
  });

  test("resuming the session that is open keeps what another pure saved to it (#257)", async () => {
    const [home, dir] = [tmp(), tmp()];
    const text = (id) => fs.readFileSync(new SessionStore(home, dir).file(id), "utf8");
    const { session } = make({ store: new SessionStore(home, dir) });
    const notes = [];
    session.notify = (note) => notes.push(note);
    session.newSession();
    const { id } = session;
    await session.agent.run("t1");
    session.save();
    const other = (content) => {
      const store = new SessionStore(home, dir);
      store.save(id, [...store.load(id), { type: "user", content }], "x", 1);
    };
    other("from other");
    await session.resume(session.store.find(id));
    assert.match(text(id), /t1[\s\S]*from other/);
    assert.match(JSON.stringify(session.agent.log), /from other/, "it goes on from there");
    assert.deepEqual([session.id, notes, session.store.list().length], [id, [], 1], "nothing of its own to keep: no copy");
    // With turns of its own that are not in the file: those move to a new session.
    await session.agent.run("mine");
    other("other again");
    await session.resume(session.store.find(id));
    assert.match(text(id), /other again/);
    assert.doesNotMatch(text(id), /mine/);
    const [fork, ...rest] = session.store.list().filter((m) => m.id !== id);
    assert.deepEqual([rest, session.id], [[], id]);
    assert.match(text(fork.id), /mine/);
    assert.deepEqual(notes, [`session ${id} was changed by another pure; this conversation continues as session ${fork.id}`]);
  });

  test("a log that was cut on disk is not taken for one that has our turns: they move to a new session (#257)", async () => {
    const [home, dir] = [tmp(), tmp()];
    const store = new SessionStore(home, dir);
    store.save("bbbbbbbb", [{ type: "user", content: "another" }], "x", 1);
    const { session } = make({ store });
    const notes = [];
    session.notify = (note) => notes.push(note);
    session.newSession();
    const { id } = session;
    await session.agent.run("FIRST");
    session.save();
    const first = fs.readFileSync(store.file(id));
    await session.agent.run("SECOND");
    session.save();
    fs.writeFileSync(store.file(id), first); // a sync tool puts an older file back
    await session.resume(store.find("bbbbbbbb"));
    const fork = store.list().find((m) => ![id, "bbbbbbbb"].includes(m.id));
    assert.match(fs.readFileSync(store.file(fork.id), "utf8"), /FIRST[\s\S]*SECOND/);
    assert.deepEqual(notes, [`session ${id} was changed by another pure; this conversation continues as session ${fork.id}`]);
  });

  test("resuming another session: it is read before this one ends, so nothing is half done when it goes away (#257)", async () => {
    const [home, dir] = [tmp(), tmp()];
    const store = new SessionStore(home, dir);
    store.save("bbbbbbbb", [{ type: "user", content: "another" }], "x", 1);
    const hook = () => void fs.rmSync(store.file("bbbbbbbb"));
    const { session } = make({ store, agent: { cwd: dir, tools: [], hooks: [{ event: "SessionEnd", run: hook }] } });
    session.newSession();
    await session.agent.run("one");
    await session.resume(store.find("bbbbbbbb"));
    assert.equal(session.id, "bbbbbbbb");
    assert.equal(session.agent.log[0].content, "another");
  });

  test("a SessionEnd hook's own event makes no copy of the session when it is opened again (#257)", async () => {
    const [home, dir] = [tmp(), tmp()];
    const hook = () => {
      throw new Error("hook failed"); // which is logged
    };
    const { session } = make({ store: new SessionStore(home, dir), agent: { cwd: dir, tools: [], hooks: [{ event: "SessionEnd", run: hook }] } });
    const notes = [];
    session.notify = (note) => notes.push(note);
    session.newSession();
    const { id } = session;
    await session.agent.run("t1");
    session.save();
    for (const content of ["a", "b", "c"]) {
      const other = new SessionStore(home, dir);
      other.save(id, [...other.load(id), { type: "user", content }], "x", 1);
      await session.resume(session.store.find(id));
      assert.equal(session.agent.log.at(-1).content, content);
    }
    assert.deepEqual([session.id, session.store.list().length, notes], [id, 1, []]);
  });

  test("two sessions resumed at once: the later save moves to a new session and says so once (#113)", async () => {
    const [home, dir] = [tmp(), tmp()];
    const { session: seed } = make({ store: new SessionStore(home, dir) });
    seed.id = "abc12345";
    await seed.agent.run("start");
    seed.save();
    // Two processes: each with its own store, both continuing abc12345.
    const open = () => {
      const store = new SessionStore(home, dir);
      const { session } = make({ store, resume: { log: store.load("abc12345"), id: "abc12345", created: 1 } });
      const notes = [];
      session.notify = (text) => notes.push(text);
      return { session, notes };
    };
    const one = open();
    const two = open();
    await one.session.agent.run("first window");
    one.session.save();
    await two.session.agent.run("second window");
    two.session.save();
    assert.equal(one.session.id, "abc12345");
    assert.deepEqual(one.notes, []);
    const fork = two.session.id;
    assert.match(fork, /^[0-9a-f]{8}$/);
    assert.notEqual(fork, "abc12345");
    assert.deepEqual(two.notes, [`session abc12345 was changed by another pure; this conversation continues as session ${fork}`]);
    // Both turns are kept, each in its own session; later saves go on quietly where each one is now.
    await two.session.agent.run("more");
    two.session.save();
    await one.session.agent.run("again");
    one.session.save();
    assert.equal(two.session.id, fork);
    assert.equal(two.notes.length, 1);
    assert.deepEqual(one.notes, []);
    const texts = (id) =>
      new SessionStore(home, dir)
        .load(id)
        .filter((e) => e.type === "user")
        .map((e) => e.content);
    assert.deepEqual(texts("abc12345"), ["start", "first window", "again"]);
    assert.deepEqual(texts(fork), ["start", "second window", "more"]);
    const ids = new SessionStore(home, dir).list().map((m) => m.id);
    assert.deepEqual(ids.sort(), ["abc12345", fork].sort());
  });

  test("--json: done names the fork saved after a SessionEnd hook", async (t) => {
    const cwd = tmp();
    const store = new SessionStore(tmp(), cwd);
    store.save("abc12345", [{ type: "user", content: "start" }], "x", 1);
    // A function, not a command: a process may not be up in the 1.5 s that these hooks have.
    const hook = () => {
      assert.equal(session.id, "abc12345", "until then the session is the one it was");
      fs.appendFileSync(store.file("abc12345"), "\n");
      throw new Error("the log names a hook that failed, so there is something to save");
    };
    const { session } = make({
      store,
      agent: { cwd, tools: [], hooks: [{ event: "SessionEnd", run: hook }] },
      resume: { log: store.load("abc12345"), id: "abc12345", created: 1 },
    });
    const notify = t.mock.method(session, "notify", () => {});
    const write = t.mock.method(process.stdout, "write", () => true);
    const exit = t.mock.method(process, "exit", () => {});
    await runJson({ session, agents: { offer() {} }, lines: { close() {} } }, "hi");
    const { event } = JSON.parse(write.mock.calls.at(-1).arguments[0]);
    write.mock.restore();
    assert.deepEqual(exit.mock.calls[0].arguments, [0]);
    assert.match(notify.mock.calls[0].arguments[0], /was changed by another pure/);
    assert.equal(event.type, "done");
    assert.notEqual(event.sessionId, "abc12345");
    const last = store.load(event.sessionId).at(-1);
    assert.deepEqual([last.event, last.failed], ["SessionEnd", "the log names a hook that failed, so there is something to save"]);
  });

  test("a failed SessionEnd fork keeps the saved id on the session and on done", async (t) => {
    const hook = () => {
      fs.appendFileSync(file, "\n");
      t.mock.method(session.store, "file", (id) => (id === original ? file : path.join(file, id)));
      throw new Error("hook failed");
    };
    const { session } = make({ agent: { cwd: tmp(), tools: [], hooks: [{ event: "SessionEnd", run: hook }] } });
    session.newSession();
    const original = session.id;
    const file = session.store.file(original);
    const notify = t.mock.method(session, "notify", () => {});
    const write = t.mock.method(process.stdout, "write", () => true);
    t.mock.method(process, "exit", () => {});
    await runJson({ session, agents: { offer() {} }, lines: { close() {} } }, "hi");
    assert.match(notify.mock.calls[0].arguments[0], /cannot save the session/);
    assert.equal(session.id, original);
    assert.equal(JSON.parse(write.mock.calls.at(-1).arguments[0]).event.sessionId, original);
  });

  test("a failed rename keeps the save and a later rename supersedes the pending name (#400)", async (t) => {
    const { session } = make();
    session.newSession();
    const { store, id } = session;
    assert.ok(session.rename("earlier"));
    await session.agent.run("hi");
    const denied = () => {
      throw Object.assign(Error("rename failed"), { code: "EPERM" });
    };
    const notes = t.mock.method(session, "notify", () => {}).mock;
    t.mock.method(store, "rename", denied, { times: 1 });
    assert.equal(session.save(), true);
    assert.equal(store.load(id).at(-1).type, "done");
    assert.match(notes.calls[0].arguments[0], /rename failed/);
    t.mock.method(fs, "readFileSync", denied, { times: 1 });
    assert.throws(() => session.rename("earlier"), { code: "EPERM" });
    assert.equal(session.title, "earlier");
    assert.ok(session.rename("latest"));
    assert.deepEqual([session.title, store.meta(id).title], ["latest", "latest"]);
    assert.deepEqual([session.save(), store.meta(id).title], [true, "latest"]);
  });

  test("a task is saved at its prompt and after each step, and while a call runs up to the step before", async () => {
    const seen = [];
    const run = async ({ slow }) => {
      // The slow one ends after the other's result is in the log and its event was read.
      if (slow) await new Promise((r) => setImmediate(r));
      seen.push(saved());
      return "x";
    };
    const { session, api } = make({
      agent: {
        cwd: tmp(),
        tools: [{ name: "look", description: "", permission: "read", inputSchema: { type: "object" }, run }],
      },
    });
    // The file as it is: load() would leave out a call without its result.
    const saved = () => fromJSONL(fs.readFileSync(session.store.file(session.id), "utf8")).map((e) => e.type);
    const answer = api.sample;
    let calls = 0;
    api.sample = async (req) => {
      // The events before this request have been read, and what they made due is saved.
      await new Promise((r) => setImmediate(r));
      seen.push(saved());
      const m = await answer(req);
      return ++calls > 1
        ? m
        : { ...m, stop_reason: "tool_use", content: ["a", "b"].map((id) => ({ type: "tool_use", id, name: "look", input: { slow: id === "b" } })) };
    };
    session.newSession();
    session.rename("mine");
    for await (const _ of session.stream("go"));
    assert.deepEqual(seen, [["user"], ["user"], ["user"], ["user", "model_response", "tool_result", "tool_result"]]);
    assert.deepEqual(
      session.store.list().map((m) => [m.title, m.turns]),
      [["mine", 1]],
    );
  });

  test("calls answered together are saved once", async (t) => {
    const { session, api } = make();
    const answer = api.sample;
    let calls = 0;
    api.sample = async (req) => {
      const m = await answer(req);
      const content = ["a", "b", "c", "d"].map((id) => ({ type: "tool_use", id, name: "none", input: {} }));
      return ++calls > 1 ? m : { ...m, stop_reason: "tool_use", content };
    };
    session.newSession();
    const writes = t.mock.method(session.store, "save").mock;
    for await (const _ of session.stream("go"));
    assert.equal(writes.callCount(), 2, "the prompt, and the step");
  });

  describe("a step is saved, beside its end,", () => {
    /**
     * A task with one step of these calls: how many results are in the log at each save after the first, which is the
     * prompt's, and how many saves there were at each question for an approval. With `waits`, each call takes until
     * what came before it has been saved.
     */
    const saves = async (t, calls, { waits = true, ...agent } = {}) => {
      const seen = [];
      let calling = 0;
      let look = () => {};
      const work = async () => {
        const wanted = 2 + calling++; // the prompt, the beginning, and a result for each call before this one
        if (waits) await new Promise((ok) => (look = () => seen.length >= wanted && ok())());
        return "ok";
      };
      const tool = (name, permission, more) => ({ name, description: "", inputSchema: { type: "object" }, permission, run: work, ...more });
      const [, send] = swarmTools({ send: work }, () => []);
      const tools = [tool("look", "read"), tool("change", "exec"), tool("agent", "read", { spawns: true }), send];
      const hidden = { find: tool("find", "read"), send: tool("send", "exec") };
      const deferred = { list: () => Object.values(hidden), get: (name) => hidden[name] };
      const { session, api } = make({ agent: { cwd: tmp(), tools, deferred, ...agent } });
      const answer = api.sample;
      let turns = 0;
      api.sample = async (req) => {
        const m = await answer(req);
        const content = calls.map((c, i) => ({ type: "tool_use", id: `t${i}`, name: c.name ?? c, input: c.input ?? {} }));
        return ++turns > 1 ? m : { ...m, stop_reason: "tool_use", content };
      };
      session.newSession();
      const save = session.store.save.bind(session.store);
      t.mock.method(session.store, "save", (id, log, ...more) => {
        seen.push(log.filter((e) => e.type === "tool_result").length);
        look();
        return save(id, log, ...more);
      });
      const asked = [];
      const run = session.stream("go");
      for await (const { event } of run) {
        if (event.type !== "approval_request") continue;
        asked.push(seen.length);
        run.send({ type: "approve", id: event.id, allow: true });
      }
      return { seen: seen.slice(1), asked };
    };

    const find = { name: "tool_call", input: { name: "find" } };
    const send = { name: "tool_call", input: { name: "send" } };

    test("not when it only reads", async (t) => {
      assert.deepEqual((await saves(t, ["look", find], { waits: false })).seen, [2]);
    });

    test("when it begins and at each result, when a call may change something", async (t) => {
      assert.deepEqual((await saves(t, ["change", "look", "change"])).seen, [0, 1, 2, 3]);
      assert.deepEqual((await saves(t, [send])).seen, [0, 1], "a deferred tool");
      assert.deepEqual((await saves(t, ["agent"])).seen, [0, 1], "a sub-agent");
      const message = { name: "send", input: { to: "a", message: "m" } };
      assert.deepEqual((await saves(t, [message])).seen, [0, 1], "a message to a worker, which nobody has to approve");
    });

    test("not while a call waits for an approval, as none has run then", async (t) => {
      assert.deepEqual(await saves(t, ["change", find, send], { canUseTool: "ask" }), { seen: [0, 1, 2, 3], asked: [1, 1] });
      const hooks = [{ event: "PreToolUse", matcher: "look", run: () => ({ ask: "a hook wants to know" }) }];
      assert.deepEqual(await saves(t, ["change", "look"], { canUseTool: "ask", hooks }), { seen: [0, 1, 2], asked: [1, 1] });
    });

    test("before a call that may change something starts, however late the run's events are read", async () => {
      const saved = () => fromJSONL(fs.readFileSync(session.store.file(session.id), "utf8")).map((e) => e.type);
      let atStart;
      let started;
      const running = new Promise((ok) => (started = ok));
      const run = async () => {
        atStart = saved();
        started();
        return "ok";
      };
      const { session, api } = make({
        agent: { cwd: tmp(), tools: [{ name: "change", description: "", permission: "exec", inputSchema: { type: "object" }, run }] },
      });
      const answer = api.sample;
      let turns = 0;
      api.sample = async (req) => {
        const m = await answer(req);
        return ++turns > 1 ? m : { ...m, stop_reason: "tool_use", content: [{ type: "tool_use", id: "a", name: "change", input: {} }] };
      };
      session.newSession();
      // Whoever reads the events is still at the model's answer when the call starts.
      for await (const { event } of session.stream("go")) if (event.type === "model_response") await running;
      assert.deepEqual(atStart, ["user", "model_response"]);
    });
  });

  test("saves that go on failing during a task are told once in it, and the one at the end too", async () => {
    const run = async () => "ok";
    const { session, api } = make({
      agent: { cwd: tmp(), tools: [{ name: "change", description: "", permission: "exec", inputSchema: { type: "object" }, run }] },
    });
    const answer = api.sample;
    let turns = 0;
    let two = false;
    api.sample = async (req) => {
      const m = await answer(req);
      const ids = two ? [`t${turns}a`, `t${turns}b`] : [`t${turns}`];
      return ++turns % 3 ? { ...m, stop_reason: "tool_use", content: ids.map((id) => ({ type: "tool_use", id, name: "change", input: {} })) } : m;
    };
    session.newSession();
    const notes = [];
    session.notify = (text) => notes.push(text);
    fs.writeFileSync(path.join(session.store.home, "sessions"), "not a folder");
    for await (const _ of session.stream("go"));
    assert.equal(notes.length, 1);
    assert.match(notes[0], /^cannot save the conversation: .*The task goes on, and pure tries again at each step\.$/s);
    assert.equal(session.save(), false);
    assert.match(notes[1], /cannot save the session/);
    for await (const _ of session.stream("again"));
    assert.equal(notes.length, 3, "and once in the next task");
    // One that fails alone, as when another program reads the file, is no news: the next save does it.
    fs.rmSync(path.join(session.store.home, "sessions"));
    const save = session.store.save.bind(session.store);
    let saves = 0;
    session.store.save = (...args) => {
      if (++saves % 2) throw new Error("EPERM");
      return save(...args);
    };
    for await (const _ of session.stream("once more"));
    assert.ok(saves > 3);
    assert.equal(notes.length, 3);
    // Nor is a moment in which the save at a result and the one before the next call both fail: they save the same.
    const failed = new Set();
    let tries = 0;
    session.store.save = (id, log, ...more) => {
      if (log.at(-1).type === "tool_result" && (failed.size === 0 || failed.has(log.length))) {
        failed.add(log.length);
        tries++;
        throw new Error("EPERM");
      }
      return save(id, log, ...more);
    };
    two = true;
    for await (const _ of session.stream("and again"));
    assert.equal(tries, 2);
    assert.equal(notes.length, 3);
  });

  test("with --session the conversation lives in that file", async () => {
    const file = path.join(tmp(), "s.jsonl");
    const { session } = make({ file });
    session.newSession();
    assert.equal(session.id, null);
    await session.agent.run("in a file");
    assert.equal(session.save(), true);
    assert.match(fs.readFileSync(file, "utf8"), /in a file/);
    assert.deepEqual(session.store.list(), []);
  });

  test("updating the current provider with no default model rebuilds its client before /model switches (#227)", async () => {
    const { createProvider } = await import("@pure-agent/ai");
    const chunk = (d, extra = {}) => ({ id: "c", object: "chat.completion.chunk", model: "m2", choices: [{ index: 0, delta: d, ...extra }] });
    const oldStub = await stubServer(() => ({ sse: [chunk({ content: "from old" }), chunk({}, { finish_reason: "stop" }), "[DONE]"] }));
    const newStub = await stubServer(() => ({ sse: [chunk({ content: "from new" }), chunk({}, { finish_reason: "stop" }), "[DONE]"] }));
    try {
      const providers = { relay: { api: "chat", baseURL: oldStub.url } };
      const { session } = make({
        provider: "relay",
        api: createProvider("relay", {}, providers),
        model: "m1",
        providers,
      });
      session.providers.relay = { api: "chat", baseURL: newStub.url };
      const res = useProvider(session, "relay");
      assert.equal(res.pick, true);
      // Subsequent non-fresh /model relay/m2 must hit the new baseURL, not reuse the old client.
      session.switchModel("relay/m2");
      const r = await session.stream("hi").result;
      assert.equal(r.result, "from new");
      assert.equal(oldStub.requests.length, 0);
      assert.equal(newStub.requests.length, 1);
      assert.equal(newStub.requests[0].body.model, "m2");
    } finally {
      await oldStub.close();
      await newStub.close();
    }
  });
});
