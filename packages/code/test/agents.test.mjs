import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { Agent, coreTools } from "@pure-agent/core";
import { agentTool, BUILTIN_AGENTS, loadAgents, withSettings } from "../dist/session/agents.js";
import { agentModel } from "../dist/session/agent-model.js";
import { AgentSet } from "../dist/session/agent-set.js";
import { api, baseURL, client, jsonRun } from "./cli-harness.mjs";
import { fakeClient, stubServer, text, toolUse } from "../../../test/helpers.mjs";

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-agents-")));

describe("agent files", () => {
  test("name, description, tools and a prompt; anything else, a taken name or an unknown tool is skipped loudly", () => {
    const cwd = tmp();
    fs.mkdirSync(path.join(cwd, ".git"));
    const dir = path.join(cwd, ".agents", "agents");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "reviewer.md"), "---\ndescription: Reviews changes\ntools: read, grep\n---\nFind bugs.\n");
    fs.writeFileSync(path.join(dir, "fast.md"), "---\ndescription: d\ncolor: red\n---\n");
    fs.writeFileSync(path.join(dir, "explore.md"), "---\ndescription: mine\n---\n");
    fs.writeFileSync(path.join(dir, "odd.md"), "---\ndescription: d\ntools: read, teleport\n---\n");
    fs.writeFileSync(path.join(dir, "rows.md"), "---\ntools:\n  - read\n  - ls\ndescription: d\n---\n");
    const r = loadAgents({ cwd, home: tmp(), userHome: tmp() });
    assert.deepEqual(r.agents, [
      {
        name: "reviewer",
        description: "Reviews changes",
        tools: ["read", "grep"],
        prompt: "Find bugs.",
        source: "project",
        file: path.join(dir, "reviewer.md"),
      },
    ]);
    const d = r.diagnostics.join("\n");
    assert.match(d, /"explore" is already built in/);
    assert.match(d, /"color" not supported, skipped/);
    assert.match(d, /unknown tool teleport, skipped/);
    assert.match(d, /rows\.md: "tools" is one line, with commas between the names, .*skipped/);
  });

  test("without a home directory a project's agent stays the project's", () => {
    const cwd = tmp();
    fs.mkdirSync(path.join(cwd, ".agents", "agents"), { recursive: true });
    fs.writeFileSync(path.join(cwd, ".agents", "agents", "mine.md"), "---\ndescription: d\nmodel: relay/m\n---\n");
    const was = process.cwd();
    process.chdir(cwd);
    try {
      for (const userHome of ["", "."]) {
        const mine = loadAgents({ cwd, home: tmp(), userHome }).agents.find((a) => a.name === "mine");
        assert.deepEqual([mine.source, mine.model], ["project", undefined]);
      }
    } finally {
      process.chdir(was);
    }
  });

  test("model and effort count in the user's files; in a project's they are left out, with a warning", () => {
    const [cwd, home, userHome] = [tmp(), tmp(), tmp()];
    fs.mkdirSync(path.join(cwd, ".git"));
    const write = (dir, name, head) => {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, `${name}.md`), `---\ndescription: d\n${head}\n---\n`);
    };
    write(path.join(cwd, ".agents", "agents"), "theirs", "model: openai/big\neffort: max");
    write(path.join(home, "agents"), "mine", "model: openai/big\neffort: low");
    write(path.join(home, "agents"), "short", "model: big");
    write(path.join(home, "agents"), "wrong", "effort: huge");
    write(path.join(userHome, ".agents", "agents"), "shared", "effort: high");
    const of = ({ agents }) => agents.map((a) => [a.name, a.source, a.model, a.effort]);
    const r = loadAgents({ cwd, home, userHome });
    assert.deepEqual(of(r), [
      ["theirs", "project", undefined, undefined],
      ["mine", "user", "openai/big", "low"],
      ["shared", "user", undefined, "high"],
    ]);
    const d = r.diagnostics.join("\n");
    assert.match(d, /theirs\.md: "model" and "effort" only count in your own agents .*, ignored/);
    assert.match(d, /short\.md: the model "big" needs its provider before it, as in openai\/big, skipped/);
    assert.match(d, /wrong\.md: effort must be one of .*\(got "huge"\), skipped/);

    // Below the home directory, in no repository: the home's own agents are still the user's.
    const below = path.join(userHome, "notes");
    fs.mkdirSync(below);
    const at = loadAgents({ cwd: below, home, userHome });
    assert.deepEqual(of(at), of(r).slice(1));
    assert.equal(at.diagnostics.length, 2);
    // The same by another name of the home directory.
    const link = path.join(tmp(), "home");
    fs.symlinkSync(userHome, link, "junction");
    for (const cwd of [link, path.join(link, "notes")]) assert.deepEqual(loadAgents({ cwd, home, userHome }), at);
  });

  test("a file that can't be read is skipped with a warning", () => {
    const home = tmp();
    fs.mkdirSync(path.join(home, "agents", "folder.md"), { recursive: true });
    fs.writeFileSync(path.join(home, "agents", "mine.md"), "---\ndescription: d\n---\n");
    const r = loadAgents({ cwd: tmp(), home, userHome: tmp() });
    assert.deepEqual(
      r.agents.map((a) => a.name),
      ["mine"],
    );
    assert.match(r.diagnostics.join("\n"), /^.*folder\.md: cannot read it \(.*\), skipped$/);
  });

  test("agent files use the shared frontmatter parser for indented tools, escapes, and comments (#406)", () => {
    const cwd = tmp();
    fs.mkdirSync(path.join(cwd, ".git"));
    const dir = path.join(cwd, ".agents", "agents");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, "wrapped.md"),
      ["---", 'description: "match \\d and say \\"hi\\"" # inline comment', "tools: read,", "  grep, glob", "---", "Check patterns.", ""].join("\n"),
    );
    fs.writeFileSync(
      path.join(dir, "nextline.md"),
      ["---", "description: Inspect files", "tools: # listed on next line", "  read, ls", "---", "Look around.", ""].join("\n"),
    );
    const r = loadAgents({ cwd, home: tmp(), userHome: tmp() });
    assert.equal(r.diagnostics.length, 0);
    assert.deepEqual(
      r.agents.map((a) => [a.name, a.description, a.tools, a.prompt]),
      [
        ["nextline", "Inspect files", ["read", "ls"], "Look around."],
        ["wrapped", 'match \\d and say "hi"', ["read", "grep", "glob"], "Check patterns."],
      ],
    );
  });
});

describe("an agent's own model", () => {
  const providers = {
    local: { api: "chat", baseURL: "http://127.0.0.1:9/v1" },
    far: { api: "chat", baseURL: "http://127.0.0.1:9/v1", keyEnv: "FAR_KEY" },
  };
  const lists = { "local/small": { efforts: ["low", "medium"], contextWindow: 9_000 } };
  const session = {
    label: "anthropic/claude-x",
    effort: "high",
    compat: false,
    env: {},
    providers,
    modelInfo: (p = "anthropic", m = "claude-x") => lists[`${p}/${m}`],
  };
  const of = (def, more = {}) => agentModel({ name: "scout", ...def }, session, { anthropic: () => false, ...more });

  test("its effort is fitted to its model, and its context window is that model's", () => {
    assert.equal(of({}), undefined);
    assert.deepEqual(of({ effort: "low" }), { label: "anthropic/claude-x", effort: "low", options: { effort: "low" } });
    const own = of({ model: "local/small" }, { compaction: { reserveTokens: 2_000 } });
    assert.deepEqual([own.label, own.effort, own.options.model], ["local/small", "medium", "small"]);
    assert.deepEqual([own.options.compaction.reserveTokens, own.options.compaction.contextWindow()], [2_000, 9_000]);
    assert.equal(of({ model: "local/small" }, { compaction: false }).options.compaction, false);
    assert.equal(of({ model: "anthropic/claude-y" }, { anthropic: () => true }).label, "anthropic/claude-y");
  });

  test("one that can't be used is an error that names the agent", () => {
    assert.throws(() => of({ model: "gone/m" }), /The agent scout can't use its model gone\/m: there is no provider gone$/);
    assert.throws(() => of({ model: "small" }), /The agent scout can't use its model small: it needs its provider before it, as in openai\/small/);
    assert.throws(() => of({ effort: "huge" }), /The agent scout can't use its effort huge: it must be one of minimal, .*max$/);
    assert.throws(() => of({ model: "far/m" }), /The agent scout can't use its model far\/m: FAR_KEY is not set/);
    assert.throws(() => of({ model: "anthropic/m" }), /The agent scout can't use .*anthropic\/m: there are no credentials for it/);
  });

  test("the setting goes before the file, and says nothing of a project's agent", () => {
    const defs = [
      { name: "explore", source: "builtin" },
      { name: "mine", source: "user", model: "local/a", effort: "low" },
      { name: "theirs", source: "project", file: "x/theirs.md" },
    ];
    const r = withSettings(defs, { explore: { effort: "max" }, mine: { model: "local/b" }, theirs: { model: "local/c" }, gone: {} });
    assert.deepEqual(r.agents, [{ ...defs[0], effort: "max" }, { ...defs[1], model: "local/b" }, defs[2]]);
    assert.match(
      r.diagnostics.join("\n"),
      /for theirs doesn't count here: this project has its own theirs \(x\/theirs\.md\)\n.* has gone, and there is no agent/,
    );
  });

  test("a sub-agent and a swarm's worker are run on it; the session's own agent is not", async () => {
    const home = tmp();
    fs.mkdirSync(path.join(home, "agents"));
    const agent = (name, model) =>
      fs.writeFileSync(path.join(home, "agents", `${name}.md`), `---\ndescription: d\nmodel: ${model}\neffort: low\n---\nI am ${name}.`);
    agent("scout", "second/m-2");
    agent("lost", "nokey/m-3");
    const second = { api: "anthropic", baseURL };
    const settings = { providers: { second, nokey: { ...second, keyEnv: "PURE_TEST_NO_SUCH_KEY" } }, agents: { scout: { model: "second/m-3" } } };
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify(settings));
    for (const swarm of [false, true]) {
      const asked = [];
      const call = (id, who) => ({
        tool: { id, name: "agent", input: { [swarm ? "role" : "agent"]: who, task: "look", ...(swarm ? { name: id } : {}) } },
      });
      api.reply = (b) => {
        asked.push([JSON.stringify(b.system).includes("I am scout"), b.model]);
        if (asked.at(-1)[0]) return { text: "found it" };
        return [call("a1", "scout"), call("a2", "lost")][b.messages.filter((m) => m.role === "assistant").length] ?? { text: "ok" };
      };
      const r = await jsonRun(["-m", "claude-main", "-C", tmp(), ...(swarm ? ["--swarm"] : []), "go"], { PURE_HOME: home });
      assert.equal(r.code, 0, r.stderr);
      const models = (own) => [...new Set(asked.filter(([is]) => is === own).map(([, model]) => model))];
      assert.deepEqual([models(true), models(false)], [["m-3"], ["claude-main"]]);
      const results = r.output.flatMap((l) => (l.event?.type === "tool_result" && l.agent === "agent" ? [l.event] : []));
      assert.match(results[1].output, /The agent lost can't use its model nokey\/m-3: PURE_TEST_NO_SUCH_KEY is not set/);
      assert.equal(results[1].isError, true);
    }
  });
});

describe("the agent tool", () => {
  test("an agent uses its provider as it is set up when it starts", async (t) => {
    const home = tmp();
    const asked = [];
    const chat = async (name) => {
      const stub = await stubServer((req) => {
        if (req.method === "POST") asked.push([name, req.headers.authorization]);
        return { sse: [{ choices: [{ index: 0, delta: { content: "ok" }, finish_reason: "stop" }] }, "[DONE]"] };
      });
      t.after(() => stub.close());
      return stub;
    };
    const [first, second] = [await chat("first"), await chat("second")];
    fs.mkdirSync(path.join(home, "agents"));
    fs.writeFileSync(path.join(home, "agents", "scout.md"), "---\ndescription: d\nmodel: far/m\n---\nI am scout.");
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ providers: { far: { api: "chat", baseURL: first.url, keyEnv: "FAR_KEY" } } }));
    const paths = [];
    api.reply = (b) =>
      b.messages.at(-1).content.some?.((c) => c.type === "tool_result")
        ? { text: "ok" }
        : { tool: { id: `t${b.messages.length}`, name: "agent", input: { agent: "scout", task: "look" } } };
    const c = await client(["-C", tmp(), "-m", "claude-main"], { PURE_HOME: home, FAR_KEY: "one" });
    const run = async () => {
      c.send({ type: "prompt", content: "go" });
      paths.push((await c.event("subagent_start")).path);
      await c.until((l) => l.agent === "agent" && l.event?.type === "done");
    };
    await run();
    const set = { type: "setup", provider: "far", api: "chat", baseURL: second.url, key: "two", save: false };
    assert.equal((await c.ask(set)).type, "state");
    await run();
    await c.close();
    assert.deepEqual(asked, [
      ["first", "Bearer one"],
      ["second", "Bearer two"],
    ]);
    assert.deepEqual(paths, ["agent/scout#1", "agent/scout#2"]);
  });

  test("an agent that was offered starts with its changes, but not another one that has its name since", async () => {
    const scout = { name: "scout", description: "d", tools: ["read"], prompt: "I am scout.", source: "user", file: "a/scout.md" };
    const steps = [[scout], [{ ...scout, prompt: "I am new." }], [{ ...scout, source: "project", file: "b/scout.md" }], []];
    let now = [scout];
    let tasks = 0;
    const started = [];
    const client = fakeClient((_, p) => {
      if (!p.tools.some((t) => t.name === "agent"))
        return (started.push(JSON.stringify(p.system).match(/I am \w+/)[0]), { content: [text("found")] });
      if (!steps.length) return { content: [text("done")] };
      now = steps.shift();
      agents.reload();
      return { content: [toolUse(`t${++tasks}`, "agent", { agent: "scout", task: "look" })], stop_reason: "tool_use" };
    });
    const agents = new AgentSet(
      () => ({ agents: now, diagnostics: [] }),
      () => undefined,
    );
    let session;
    const tool = agentTool(
      agents,
      () => session,
      () => "base",
    );
    session = new Agent({ client, tools: [...coreTools, tool], system: "base" });
    await session.run("go");
    const outputs = session.log.flatMap((e) => (e.type === "tool_result" ? [e.output] : []));
    assert.deepEqual(outputs.slice(0, 2), ["found", "found"]);
    assert.match(outputs[2], /The agent scout is another one now\. The next task has the agents as they are then/);
    assert.match(outputs[3], /The agent scout is gone\./);
    // The next task offers the one that has the name now.
    now = [{ ...scout, prompt: "I am other.", source: "project", file: "b/scout.md" }];
    steps.push(now);
    agents.reload();
    agents.offer();
    await session.run("again");
    assert.deepEqual(started, ["I am scout", "I am new", "I am other"]);
  });

  test("while swarm mode is off the model knows that there is one, and who turns it on", () => {
    const agents = new AgentSet(
      () => ({ agents: [{ name: "scout", description: "d", tools: ["read"], source: "user" }], diagnostics: [] }),
      () => undefined,
    );
    const { description } = agentTool(
      agents,
      () => undefined,
      () => "base",
    );
    assert.match(description, /swarm.*is off.*only the user.*\/swarm <task>/s);
    // The list of the agents stays last.
    assert.match(description, /\nAgents:\n- scout: d$/);
  });

  test("an agent whose effort changes during a task goes on counting its runs", async () => {
    const def = { name: "scout", description: "d", tools: ["read"], source: "user" };
    let runs = 0;
    const client = fakeClient((_, p) => {
      if (!p.tools.some((t) => t.name === "agent")) return { content: [text("found")] };
      if (++runs > 2) return { content: [text("done")] };
      return { content: [toolUse(`t${runs}`, "agent", { agent: "scout", task: "look" })], stop_reason: "tool_use" };
    });
    let session;
    const levels = ["low", "high"];
    const own = () => ({ label: "anthropic/m", effort: levels[0], options: { effort: levels.shift() } });
    const tool = agentTool(
      new AgentSet(() => ({ agents: [def], diagnostics: [] }), own),
      () => session,
      () => "base",
    );
    session = new Agent({ client, tools: [...coreTools, tool], system: "base" });
    const r = await session.run("go");
    assert.deepEqual(
      r.children.map((c) => c.path),
      ["agent/scout#1", "agent/scout#2"],
    );
  });

  test("explore gets only its read tools, never the agent tool, and its own system prompt", async () => {
    let child;
    const client = fakeClient((n, params) => {
      if (n === 1) return { stop_reason: "tool_use", content: [toolUse("a", "agent", { agent: "explore", task: "where is x?" })] };
      if (params.system.includes("exploring code")) {
        child = params;
        return { content: [text("in x.ts")] };
      }
      return { content: [text("done")] };
    });
    let session;
    const found = { agents: BUILTIN_AGENTS, diagnostics: [] };
    const agents = new AgentSet(
      () => found,
      () => undefined,
    );
    const tool = agentTool(
      agents,
      () => session,
      () => "base",
    );
    session = new Agent({ client, tools: [...coreTools, tool], system: "base" });
    const r = await session.run("find x");
    assert.equal(r.stopReason, "end_turn");
    assert.deepEqual(
      child.tools.map((t) => t.name),
      ["read", "ls", "glob", "grep"],
    );
    assert.match(child.system, /^base\n\nYou are a sub-agent exploring code/);
    assert.equal(session.log.find((e) => e.type === "tool_result").output, "in x.ts");
    assert.equal(r.children[0].path, "agent/explore#1");
  });
});
