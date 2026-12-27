// The agents over --rpc (modes/rpc-agents.ts), and how the user's files and setting are changed (session/agent-changes.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { agentText, saveAgentFile } from "../dist/session/agent-changes.js";
import { loadAgents } from "../dist/session/agents.js";
import { api, baseURL, client, tmp } from "./cli-harness.mjs";

const write = (file, text) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text), file);
/** A home with the provider `second`, which is there, and `nokey`, whose key is not; and a repository to work in. */
const place = () => {
  const [home, cwd, user] = [tmp(), tmp(), tmp()];
  fs.mkdirSync(path.join(cwd, ".git"));
  const second = { api: "anthropic", baseURL };
  const config = write(
    path.join(home, "config.json"),
    JSON.stringify({ theme: "dark", providers: { second, nokey: { ...second, keyEnv: "PURE_TEST_NO_SUCH_KEY" } } }),
  );
  const setting = () => JSON.parse(fs.readFileSync(config, "utf8")).agents;
  return { home, cwd, user, setting, env: { PURE_HOME: home, HOME: user, USERPROFILE: user } };
};
const rows = (line) => Object.fromEntries(line.agents.map((a) => [a.name, a]));
const refused = async (c, msg, why) => {
  const r = await c.ask(msg);
  assert.equal(r.type, "error", JSON.stringify(r));
  assert.match(r.message, why);
};
const scout = { name: "scout", description: "Looks: far & wide #1", prompt: "I am scout.\n\n---\nEnd." };

describe("--rpc agents", () => {
  test("lists the built-in ones, the user's with their text, and the project's, and what is wrong", async () => {
    const { home, cwd, user, env } = place();
    const mine = write(path.join(home, "agents", "mine.md"), "---\ndescription: d\ntools: read, ls\nmodel: nokey/m\neffort: low\n---\nBe kind.\n");
    const shared = write(path.join(user, ".agents", "agents", "shared.md"), "---\ndescription: s\n---\n");
    const theirs = write(path.join(cwd, ".agents", "agents", "theirs.md"), "---\ndescription: t\nmodel: second/m\n---\nHidden.\n");
    const c = await client(["-C", cwd], env);
    const line = await c.ask({ type: "agents" });
    const { explore, general, mine: own } = rows(line);
    assert.deepEqual([explore.source, explore.tools, "prompt" in explore], ["built-in", ["read", "ls", "glob", "grep"], false]);
    assert.deepEqual(Object.keys(general), ["name", "description", "source"]);
    assert.match(own.version, /^[0-9a-f]{64}$/);
    assert.deepEqual(line.agents.slice(2), [
      { name: "theirs", description: "t", source: "project", path: theirs },
      {
        name: "mine",
        description: "d",
        source: "user",
        path: mine,
        tools: ["read", "ls"],
        model: "nokey/m",
        effort: "low",
        prompt: "Be kind.",
        version: own.version,
      },
      { name: "shared", description: "s", source: "user", path: shared, prompt: "" },
    ]);
    assert.equal(line.problems.length, 2);
    assert.match(
      line.problems.join("\n"),
      /theirs\.md: "model" only count.*\nThe agent mine can't use its model nokey\/m: PURE_TEST_NO_SUCH_KEY is not set/,
    );
    await refused(c, { type: "set_agent", name: "theirs", effort: "low" }, /theirs is this project's agent/);
    await refused(c, { type: "remove_agent", name: "theirs" }, /the agent theirs is in .*theirs\.md: change it there/);
    await refused(c, { type: "remove_agent", name: "shared" }, /the agent shared is in .*shared\.md: change it there/);
    await refused(c, { type: "remove_agent", name: "explore" }, /explore is built in/);
    await refused(c, { type: "save_agent", agent: scout, name: "gone" }, /no agent named "gone"/);
    await c.close();
  });

  test("set_agent gives a model from the next start of the agent on, null takes it back, and what can't be used is refused", async () => {
    const { cwd, setting, env } = place();
    const asked = [];
    let changed;
    const change = new Promise((ok) => (changed = ok));
    api.reply = async (b) => {
      const sub = JSON.stringify(b.system).includes("sub-agent exploring");
      asked.push([sub ? "explore" : "main", b.model]);
      const turn = b.messages.filter((m) => m.role === "assistant").length;
      if (sub || turn === 2) return { text: "ok" };
      if (turn === 1) await change;
      return { tool: { id: `t${turn}`, name: "agent", input: { agent: "explore", task: "look" } } };
    };
    const c = await client(["-C", cwd, "-m", "claude-main"], env);
    c.send({ type: "prompt", content: "go" });
    await c.event("subagent_end");
    assert.equal(rows(await c.ask({ type: "set_agent", name: "explore", model: "second/m-2", effort: "low" })).explore.model, "second/m-2");
    changed();
    await c.until((l) => l.agent === "agent" && l.event?.type === "done");
    assert.deepEqual(asked.filter(([who]) => who === "explore").flat(), ["explore", "claude-main", "explore", "m-2"]);
    assert.deepEqual(new Set(asked.flatMap(([who, model]) => (who === "main" ? [model] : []))), new Set(["claude-main"]));
    assert.deepEqual(setting(), { explore: { model: "second/m-2", effort: "low" } });

    await refused(c, { type: "set_agent", name: "explore", model: "nokey/m" }, /The agent explore can't use its model nokey\/m/);
    await refused(c, { type: "set_agent", name: "explore", model: "m-2" }, /"model" is "<provider>\/<id>"/);
    await refused(c, { type: "set_agent", name: "explore", effort: "huge" }, /"effort" is one of/);
    await refused(c, { type: "set_agent", name: "explore" }, /needs "model" or "effort"/);
    await refused(c, { type: "set_agent", name: "nobody", effort: "low" }, /no agent named "nobody"/);
    assert.deepEqual(setting(), { explore: { model: "second/m-2", effort: "low" } });
    const { model, effort } = rows(await c.ask({ type: "set_agent", name: "explore", model: null })).explore;
    assert.deepEqual([model, effort, setting()], [undefined, "low", { explore: { effort: "low" } }]);
    await c.ask({ type: "set_agent", name: "explore", effort: null });
    assert.equal(setting(), undefined);
    await c.close();
  });

  test("while config.json can't be read, the agents keep their models; a bad entry is named, and the others count", async () => {
    const { home, cwd, env } = place();
    const file = path.join(home, "config.json");
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    const own = { explore: { model: "second/m-2" }, general: { effort: "low" } };
    write(file, JSON.stringify({ ...config, agents: own }));
    const c = await client(["-C", cwd], env);
    write(file, '{ "agents": ');
    const broken = await c.ask({ type: "agents" });
    assert.deepEqual([rows(broken).explore.model, rows(broken).general.effort], ["second/m-2", "low"]);
    assert.match(broken.problems.join("\n"), /^.*config\.json is not valid JSON \(line \d+, column \d+\); it is ignored$/);
    write(file, JSON.stringify({ ...config, theme: 1, agents: { ...own, general: { tools: "read" } } }));
    const partly = await c.ask({ type: "agents" });
    assert.deepEqual([rows(partly).explore.model, rows(partly).general.effort], ["second/m-2", undefined]);
    assert.match(partly.problems.join("\n"), /^.*config\.json: bad value for "agents\.general", ignored$/);
    await c.close();
  });

  test("save_agent adds one that the next task can start, changes it and gives it another name; remove_agent deletes it", async () => {
    const { home, cwd, setting, env } = place();
    const file = (name) => path.join(home, "agents", `${name}.md`);
    const lists = [];
    api.reply = (b) => (lists.push(b.tools.find((t) => t.name === "agent").input_schema.properties.agent.enum), { text: "ok" });
    const c = await client(["-C", cwd], env);
    await c.run("one");
    const added = await c.ask({ type: "save_agent", agent: { ...scout, tools: ["read"], model: "second/m-2" } });
    const { version, ...row } = rows(added).scout;
    assert.deepEqual(row, { ...scout, source: "user", path: file("scout"), tools: ["read"], model: "second/m-2" });
    await c.run("two");
    assert.deepEqual(lists, [
      ["explore", "general"],
      ["explore", "general", "scout"],
    ]);
    await refused(c, { type: "save_agent", agent: scout }, /there is an agent named scout already \(.*scout\.md\)/);
    await refused(c, { type: "save_agent", agent: { ...scout, name: "general" } }, /there is an agent named general already, built in/);
    write(file("broken"), "no frontmatter");
    await refused(c, { type: "save_agent", agent: { ...scout, name: "broken" } }, /there is a file .*broken\.md already/);
    assert.equal(fs.readFileSync(file("broken"), "utf8"), "no frontmatter");

    // What the setting said of it goes: the saved text would not count otherwise.
    await c.ask({ type: "set_agent", name: "scout", effort: "max" });
    const next = { ...scout, name: "seer", effort: "low" };
    await refused(c, { type: "save_agent", agent: next, name: "scout", version: "0" }, /scout\.md has changed since it was read/);
    const renamed = rows(await c.ask({ type: "save_agent", agent: next, name: "scout", version }));
    assert.deepEqual([renamed.scout, renamed.seer.effort, renamed.seer.model, renamed.seer.tools], [undefined, "low", undefined, undefined]);
    assert.deepEqual([fs.existsSync(file("scout")), setting()], [false, undefined]);
    await refused(c, { type: "save_agent", agent: { ...next, name: "explore" }, name: "seer" }, /there is an agent named explore already/);

    await refused(c, { type: "remove_agent", name: "seer", version }, /seer\.md has changed since it was read/);
    assert.equal(rows(await c.ask({ type: "remove_agent", name: "seer" })).seer, undefined);
    assert.equal(fs.existsSync(file("seer")), false);
    for (const [bad, why] of [
      [{ name: "No" }, /"name" of an agent has lowercase/],
      [{ name: "nul" }, /can't be the name of a file on Windows/],
      [{ description: " " }, /needs a "description"/],
      [{ prompt: undefined }, /needs a string "prompt"/],
      [{ tools: ["teleport"] }, /"tools" is a list of read/],
      [{ color: "red" }, /"agent" has no field "color"/],
      [{ model: "nokey/m" }, /The agent scout can't use its model nokey\/m/],
    ])
      await refused(c, { type: "save_agent", agent: { ...scout, ...bad } }, why);
    assert.deepEqual(fs.readdirSync(path.join(home, "agents")), ["broken.md"]);
    await c.close();
  });
});

test("another name for an agent whose file is edited meanwhile is refused, and the edit stays", (t) => {
  const home = tmp();
  const dir = path.join(home, "agents");
  const agent = { name: "old", description: "Looks", prompt: "p" };
  const file = write(path.join(dir, "old.md"), agentText(agent));
  const edited = agentText({ ...agent, prompt: "edited" });
  const { fsyncSync } = fs;
  t.mock.method(fs, "fsyncSync", (fd) => {
    fsyncSync(fd);
    fs.writeFileSync(file, edited);
  });
  const was = { name: "old", file };
  assert.throws(() => saveAgentFile(home, { ...agent, name: "new" }, was), /old\.md has changed since it was read; nothing was saved/);
  assert.deepEqual([fs.readdirSync(dir), fs.readFileSync(file, "utf8")], [["old.md"], edited]);
  t.mock.reset();
  saveAgentFile(home, { ...agent, name: "new" }, was);
  assert.deepEqual(fs.readdirSync(dir), ["new.md"]);
});

test("an agent's file reads back as it was given", () => {
  const home = tmp();
  const given = [
    { name: "a", description: 'Says "yes": \\n # not a comment', prompt: "---\nname: b\n---" },
    { name: "b", description: "- a list?", tools: [], prompt: "" },
    { name: "c", description: "Plain words, no more.", tools: ["read", "shell"], model: "x/y/z:free", effort: "max", prompt: "One.\n\n  Two." },
    { name: "d", description: "'quoted'", prompt: "p" },
  ];
  for (const a of given) write(path.join(home, "agents", `${a.name}.md`), agentText(a));
  const { agents, diagnostics } = loadAgents({ cwd: tmp(), home, userHome: tmp() });
  assert.deepEqual(diagnostics, []);
  assert.deepEqual(
    agents.map(({ source: _, file: __, prompt = "", ...a }) => ({ ...a, prompt })),
    given.map((a) => ({ ...a })),
  );
});
