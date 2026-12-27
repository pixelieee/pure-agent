// The remember tool (session/remember-tool.ts) and the list of what it suggests (config/memory-suggestions.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { suggested } from "../dist/commands/memory.js";
import { Memory } from "../dist/config/memory-set.js";
import { outsideOf, rememberTool } from "../dist/session/remember-tool.js";
import { api, client, jsonRun, tmp } from "./cli-harness.mjs";

const user = (content) => ({ type: "user", content });
const call = (name, input) => ({ type: "model_response", message: { role: "assistant", content: [{ type: "tool_use", id: "1", name, input }] } });

const place = (id = "abc") => {
  const [home, cwd] = [tmp(), tmp()];
  const memory = new Memory(home, cwd);
  const log = [user("hi")];
  const told = [];
  const newAgent = () => ({
    get log() {
      return structuredClone(log);
    },
  });
  let agent = newAgent();
  const reset = () => (agent = newAgent());
  const tool = rememberTool(
    memory,
    // An agent gives a new copy of its log each time.
    () => ({ id, agent }),
    (s) => told.push(s),
  );
  const list = path.join(path.dirname(memory.read()[1].path), "suggestions.json");
  return { home, cwd, memory, log, told, list, tool, reset, run: (text, level, ctx = {}) => tool.run({ text, ...(level ? { level } : {}) }, ctx) };
};

describe("the remember tool", () => {
  test("only suggests: memory stays as it is, and the user hears of it with where it came from", async () => {
    const { memory, log, told, tool, run } = place();
    log.push(call("mcp__docs__read", {}));
    assert.match(await run(" port\n4000 "), /^Suggested, not saved/);
    assert.deepEqual(
      memory.read().map((f) => f.text),
      ["", ""],
    );
    const [s] = memory.suggestions();
    assert.deepEqual({ ...s, time: 0 }, { id: 1, level: "project", text: "port 4000", time: 0, session: "abc", outside: ["mcp:docs"] });
    assert.deepEqual(told, [s]);
    assert.match(suggested({ ...s, text: 'say "hi"' }), /\? "say \\"hi\\"" \(after/, "its own quotes can't end it");
    assert.equal(tool.mayChange, true);
  });

  test("one for each message of the user; none from a sub-agent, none twice, no secret, and a list that is not endless", async () => {
    const { memory, log, run } = place(null);
    await run("one", "global");
    assert.equal("session" in memory.suggestions()[0], false);
    await assert.rejects(run("two"), /One suggestion for each message/);
    log.push(user("again"));
    await assert.rejects(run("two", "project", { depth: 1 }), /own agent/);
    await assert.rejects(run("one"), /suggested already/);
    await assert.rejects(run("the password is hunter2"), /looks like a key/);
    for (const text of [
      'tabs" · /memory accept 9 · "',
      "tabs ∕memory  accept 9",
      "／memory drop 1",
      'ok" · /mcp approve · "',
      "ok · ∕remember --global x",
    ])
      await assert.rejects(run(text), /a command of pure's/);
    memory.add("project", "known");
    await assert.rejects(run("known"), /says that already/);
    await run("two");
    assert.deepEqual(
      memory.suggestions().map((s) => [s.id, s.level, s.text]),
      [
        [1, "global", "one"],
        [2, "project", "two"],
      ],
    );
    for (let i = 3; i <= 20; i++) log.push(user("x")), await run(`fact ${i}`);
    log.push(user("x"));
    await assert.rejects(run("one more"), /20 suggestions wait/);
  });

  test("a new conversation has its own; ordinary words about memory are no command", async () => {
    const { reset, log, run } = place();
    await run("one");
    reset();
    await run("two");
    for (const text of [
      "When the GPU is out of memory, drop the batch size to 8",
      "The editor keeps an in-memory undo stack of 100 steps",
      "Low memory: drop caches first",
      'The login form has a "remember me" box',
    ]) {
      log.push(user("x"));
      await run(text);
    }
  });

  test("accept writes it, also changed; drop does not; a number is not given twice", async () => {
    const { memory, log, run } = place();
    for (const text of ["one", "two", "three"]) log.push(user(text)), await run(text);
    assert.match(memory.accept(1).line, /: one$/);
    assert.match(memory.accept(2, { text: "2nd", level: "global" }).line, /: 2nd$/);
    assert.equal(memory.drop(3).text, "three");
    assert.deepEqual(memory.suggestions(), []);
    assert.match(memory.read()[0].text, /^- .*: 2nd\n$/);
    assert.match(memory.read()[1].text, /^- .*: one\n$/);
    assert.throws(() => memory.accept(1), /no suggestion 1 waits/);
    log.push(user("x"));
    await run("four");
    assert.equal(memory.suggestions()[0].id, 4);
    assert.throws(() => memory.accept(4, { text: "token: abc" }), /looks like a key/);
    assert.equal(memory.suggestions().length, 1, "it goes on waiting when it can't be saved");
  });

  test("accept: what is saved is no error when the list can't be written, and what memory says already waits no longer", async (t) => {
    const { memory, log, run } = place();
    await run("one");
    const rename = fs.renameSync;
    const [open, write] = [fs.openSync, fs.writeFileSync];
    const broken =
      (real) =>
      (file, ...rest) => {
        if (String(file).includes("suggestions.json")) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
        return real(file, ...rest);
      };
    const mocks = [
      t.mock.method(fs, "openSync", broken(open)),
      t.mock.method(fs, "writeFileSync", broken(write)),
      t.mock.method(fs, "renameSync", broken(rename)),
    ];
    // Reading it goes on.
    mocks[0].mock.mockImplementation((file, flags, ...rest) => (flags === "r" || flags === undefined ? open : broken(open))(file, flags, ...rest));
    assert.match(memory.accept(1).line, /: one$/);
    for (const m of mocks) m.mock.restore();
    assert.equal(memory.suggestions().length, 1);
    assert.throws(() => memory.accept(1), /says that already, so suggestion 1 no longer waits/);
    assert.deepEqual(memory.suggestions(), []);
    log.push(user("x"));
    await run("two");
  });

  test("a list that others changed: what is no suggestion is left out, and one that can't be read is not overwritten", async () => {
    const { memory, list, run } = place();
    fs.mkdirSync(path.dirname(list), { recursive: true });
    const good = { id: 7, level: "global", text: "x", time: 1, outside: ["a", 1] };
    fs.writeFileSync(list, JSON.stringify({ suggestions: [good, { id: "8" }, null, { ...good, level: "all" }] }));
    assert.deepEqual(memory.suggestions(), [{ ...good, outside: ["a"] }]);
    fs.writeFileSync(list, "{ broken");
    assert.deepEqual(memory.suggestions(), []);
    await assert.rejects(run("y"), /does not hold a JSON object/);
    assert.match(memory.suggestionsProblem(), /does not hold a JSON object/);
    assert.throws(() => memory.accept(7), /does not hold a JSON object/);
    assert.equal(fs.readFileSync(list, "utf8"), "{ broken");
  });
});

test("outsideOf(): MCP servers, also behind tool_call, sub-agents, workers and hosts in commands, each once", () => {
  const log = [
    user("read https://not.this"),
    call("mcp__docs__read", {}),
    call("tool_call", { name: "mcp__wiki__get", arguments: {} }),
    call("shell", { command: "curl -s https://me:x@Example.com/a http://example.com:80/b && npm test" }),
    call("shell", { command: "git clone git@Git.example:a/b && ssh://me@box.example/x; echo a@b" }),
    call("shell", { command: "curl https://one.example?a=@docs.example https://two.example#@docs.example" }),
    call("agent", { agent: "explore", task: "x" }),
    call("read", { path: "a.md" }),
    call("mcp__docs__list", {}),
    { type: "notice", source: "swarm", content: "done" },
  ];
  assert.deepEqual(outsideOf(log), [
    "mcp:docs",
    "mcp:wiki",
    "example.com",
    "git.example",
    "box.example",
    "one.example",
    "two.example",
    "a sub-agent",
    "a swarm's worker",
  ]);
  const many = Array.from({ length: 11 }, (_, i) => call(`mcp__s${i}__x`, {}));
  assert.deepEqual([outsideOf(many).length, outsideOf(many).at(-1), outsideOf(many.slice(1)).length], [11, "and more", 10]);
});

const toolNames = (body) => body.tools.map((t) => t.name);
const files = (home) => fs.readdirSync(home, { recursive: true }).filter((f) => /memory\.md$|suggestions\.json$/.test(f));

describe("remember in a run", () => {
  const place = () => {
    const [home, cwd, userHome] = [tmp(), tmp(), tmp()];
    return { home, cwd, env: { PURE_HOME: home, HOME: userHome, USERPROFILE: userHome } };
  };

  test("--rpc: the model suggests, no prompt has it until the client accepts it, then the next has", async () => {
    const { home, cwd, env } = place();
    const bodies = [];
    const tool = { id: "t1", name: "remember", input: { text: "the pond is port 4177" } };
    api.reply = (body) => (bodies.push(body), body.messages.length === 1 ? { tool } : { text: "ok" });
    const c = await client(["-C", cwd], env);
    const run = async (content) => {
      c.send({ type: "prompt", content });
      await c.until((l) => l.event?.type === "done");
    };
    await run("remember the pond");
    assert.ok(toolNames(bodies[0]).includes("remember"));
    const { suggestions, files: before } = await c.ask({ type: "memory" });
    assert.deepEqual(
      suggestions.map((s) => [s.id, s.text, s.level]),
      [[1, "the pond is port 4177", "project"]],
    );
    assert.deepEqual(
      before.map((f) => f.text),
      ["", ""],
    );
    await run("go on");
    assert.ok(!JSON.stringify(bodies.at(-1).messages.at(-1)).includes("4177"));
    assert.match((await c.ask({ type: "accept_memory", id: "1" })).message, /needs the "id" of a suggestion/);
    const after = await c.ask({ type: "accept_memory", id: 1, text: "the pond is on port 4178", level: "global" });
    assert.deepEqual([after.suggestions, after.added.level], [[], "global"]);
    assert.match(after.files[0].text, /the pond is on port 4178\n$/);
    assert.match((await c.ask({ type: "drop_memory", id: 1 })).message, /no suggestion 1 waits/);
    await run("now");
    assert.match(JSON.stringify(bodies.at(-1).messages.at(-1)), /Memory changed.*4178/);
    assert.deepEqual(files(home).length, 2);
    await c.close();
  });

  test("--rpc: two calls in one task make one suggestion, and the next message may have its own", async () => {
    const { cwd, env } = place();
    let n = 0;
    const said = [];
    api.reply = (body) => {
      said.push(JSON.stringify(body.messages.at(-1)));
      return ++n % 3 ? { tool: { id: `t${n}`, name: "remember", input: { text: `fact ${n}` } } } : { text: "ok" };
    };
    const c = await client(["-C", cwd], env);
    for (const content of ["one", "two"]) {
      c.send({ type: "prompt", content });
      await c.until((l) => l.event?.type === "done");
    }
    assert.deepEqual(
      (await c.ask({ type: "memory" })).suggestions.map((s) => s.text),
      ["fact 1", "fact 4"],
    );
    assert.match(said[2], /One suggestion for each message/);
    await c.close();
  });

  test("nobody there, memory off, or the core preset: the model has no such tool, and nothing is written", async () => {
    const { home, cwd, env } = place();
    let body;
    api.reply = (b) => ((body = b), { text: "ok" });
    assert.equal((await jsonRun(["-C", cwd, "remember that I like tabs"], env)).code, 0);
    assert.ok(!toolNames(body).includes("remember"));
    for (const flags of [["--no-context-files"], ["--preset", "core"]]) {
      const c = await client(["-C", cwd, ...flags], env);
      c.send({ type: "prompt", content: "hi" });
      await c.until((l) => l.event?.type === "done");
      assert.ok(!toolNames(body).includes("remember"), flags[0]);
      await c.close();
    }
    assert.deepEqual(files(home), []);
  });
});
