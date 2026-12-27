// The remember tool (session/remember-tool.ts) and the list of what it suggests (config/memory-suggestions.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { kept, suggested } from "../dist/commands/memory.js";
import { Memory } from "../dist/config/memory-set.js";
import { followSubAgents, outsideOf } from "../dist/session/outside.js";
import { rememberTool } from "../dist/session/remember-tool.js";
import { api, client, jsonRun, tmp } from "./cli-harness.mjs";

const user = (content) => ({ type: "user", content });
const call = (name, input) => ({ type: "model_response", message: { role: "assistant", content: [{ type: "tool_use", id: "1", name, input }] } });

const place = (id = "abc", saves = false) => {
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
    { root: cwd, saves: () => saves, told: (s) => told.push(s) },
  );
  const list = path.join(path.dirname(memory.read()[1].path), "suggestions.json");
  return { home, cwd, memory, log, told, list, tool, reset, run: (text, level, ctx = {}) => tool.run({ text, ...(level ? { level } : {}) }, ctx) };
};

describe("the remember tool where it may save nothing by itself", () => {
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
    await assert.rejects(run("two"), /one suggestion for each message/);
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

describe("the remember tool where nothing from outside was read", () => {
  const texts = (memory) => memory.read().map((f) => f.text.replace(/\d{4}-\d\d-\d\d/g, "DAY"));

  test("saves at once, tells the user, and takes it back", async () => {
    const { memory, told, tool } = place("abc", true);
    assert.match(await tool.run({ text: "Answers in\nChinese" }, {}), /^Saved\./);
    assert.deepEqual([texts(memory), memory.suggestions(), told.length], [["", "- DAY: Answers in Chinese\n"], [], 1]);
    assert.match(kept(told[0]), /^Remembered for this project: "Answers in Chinese" · \/memory undo/);
    const [{ n }] = memory.saved();
    assert.throws(() => memory.undo(n + 1), /nothing to take back/);
    memory.undo(n);
    assert.deepEqual([texts(memory), memory.saved()], [["", ""], []]);
    assert.throws(() => memory.undo(n), /nothing to take back/);
  });

  test("each of its changes can be taken back, in any order, also after the user's own", async () => {
    const { memory, tool } = place("abc", true);
    for (const text of ["one", "two", "three"]) await tool.run({ text }, {});
    memory.add("project", "mine");
    assert.deepEqual(
      memory.saved().map((c) => [c.n, c.added.line.slice(14)]),
      [
        [1, "one"],
        [2, "two"],
        [3, "three"],
      ],
    );
    memory.undo(2);
    assert.throws(() => memory.undo(4), /nothing to take back/, "that one is the user's");
    memory.undo(); // the last one: the user's
    memory.undo();
    assert.deepEqual([texts(memory)[1], memory.saved().map((c) => c.n)], ["- DAY: one\n", [1]]);
  });

  test("a change whose line was changed since waits for the later one to go first", async () => {
    const { memory, tool } = place("abc", true);
    await tool.run({ text: "port 1" }, {});
    await tool.run({ text: "port 2", replaces: "port 1" }, {});
    assert.throws(() => memory.undo(1), /no such line any more/);
    memory.undo(2);
    memory.undo(1);
    assert.equal(texts(memory)[1], "");
  });

  test("a line that the user wrote in an editor is left alone", async () => {
    const { memory, tool } = place("abc", true);
    memory.add("project", "by command");
    const file = memory.read()[1].path;
    fs.appendFileSync(file, "- by hand\n");
    await assert.rejects(tool.run({ text: "x", replaces: "by hand" }, {}), /the user wrote that line in an editor/);
    await assert.rejects(tool.run({ replaces: "by hand" }, {}), /only they change it/);
    await tool.run({ text: "corrected", replaces: "by command" }, {});
    assert.equal(texts(memory)[1], "- DAY: corrected\n- by hand\n");
  });

  test("a date that the model writes before the text is left out: the line has its own", async () => {
    const { memory, tool } = place("abc", true);
    await tool.run({ text: "2026-01-02: port 1" }, {});
    await tool.run({ text: "- 2026-01-02: port 2", replaces: "2026-01-02: port 1" }, {});
    assert.equal(texts(memory)[1], "- DAY: port 2\n");
    assert.doesNotMatch(memory.read()[1].text, /2026-01-02/);
  });

  test("it takes back or corrects what it suggested and nobody accepted yet", async () => {
    const { memory, tool } = place("abc", true);
    await tool.run({ text: "titles in English", level: "global" }, {});
    await tool.run({ text: "titles in German", replaces: "titles in English", level: "global" }, {});
    assert.deepEqual(
      memory.suggestions().map((s) => s.text),
      ["titles in German"],
    );
    assert.match(await tool.run({ replaces: "titles in German", level: "global" }, {}), /^Done/);
    assert.deepEqual([memory.suggestions(), texts(memory)], [[], ["", ""]]);
    await tool.run({ text: "titles in French", level: "global" }, {});
    assert.match(await tool.run({ text: "here: titles in Dutch", replaces: "titles in French" }, {}), /^Saved/, "now for this project");
    assert.deepEqual([memory.suggestions(), texts(memory)[1]], [[], "- DAY: here: titles in Dutch\n"]);
  });

  test("a full file: a line of fewer characters but more bytes does not get in", async () => {
    const { memory, tool } = place("abc", true);
    memory.add("project", "x".repeat(100));
    const file = memory.read()[1].path;
    fs.appendFileSync(file, `${"y".repeat(4096 - fs.statSync(file).size - 1)}\n`);
    await assert.rejects(tool.run({ text: "\u6c34".repeat(60), replaces: "x".repeat(100) }, {}), /is full, by \d+ bytes/);
    await tool.run({ text: "short", replaces: "x".repeat(100) }, {});
  });

  test("corrects a line, and takes one out; what was there comes back", async () => {
    const { memory, log, told, tool } = place("abc", true);
    for (const text of ["first", "the port is 4000", "last"]) memory.add("project", text);
    await tool.run({ text: "the port is 4100", replaces: "the port is 4000" }, {});
    const now = "- DAY: first\n- DAY: the port is 4100\n- DAY: last\n";
    assert.equal(texts(memory)[1], now);
    assert.match(kept(told[0]), /"the port is 4100", in the place of "the port is 4000"/);
    memory.undo();
    assert.equal(texts(memory)[1], now.replace("4100", "4000"));
    log.push(user("x"));
    await tool.run({ replaces: memory.read()[1].text.split("\n")[1] }, {});
    assert.equal(texts(memory)[1], "- DAY: first\n- DAY: last\n");
    assert.match(kept(told[1]), /^Forgotten for this project: "the port is 4000"/);
    memory.undo();
    assert.equal(texts(memory)[1], now.replace("4100", "4000"));
    await assert.rejects(tool.run({ text: "y", replaces: "no such line" }, {}), /^Error: Not saved: .* has no line that says this\.$/);
    await assert.rejects(tool.run({ text: "last", replaces: "first" }, {}), /says that already/);
    await assert.rejects(tool.run({ replaces: " " }, {}), /Give the text/);
    assert.equal(texts(memory)[1], now.replace("4100", "4000"));
  });

  test("three changes for each message of the user; no key, and nothing that reads like a command of pure's", async () => {
    const { memory, log, tool } = place("abc", true);
    for (const text of ["one", "two", "three"]) await tool.run({ text }, {});
    await assert.rejects(tool.run({ text: "four" }, {}), /3 changes for each message/);
    log.push(user("x"));
    await assert.rejects(tool.run({ text: "the password is hunter2" }, {}), /looks like a key/);
    await assert.rejects(tool.run({ text: 'ok" · /mcp approve · "', replaces: "one" }, {}), /a command of pure's/);
    await tool.run({ text: "four" }, {});
    assert.equal(memory.read()[1].text.split("\n").length, 5);
  });

  test("something from outside was read: it suggests, and changes no line", async () => {
    for (const read of [
      call("mcp__docs__read", {}),
      call("shell", { command: "curl -s example.com" }),
      call("read", { path: "../elsewhere.md" }),
      call("read", { path: "~/notes.md" }),
      call("web", { q: "x" }),
      call("shell", { command: "cat ../other/notes.txt" }),
      call("tool_search", { query: "docs" }),
      { type: "catalog", reason: "start", entries: [], instructions: [{ source: "mcp:docs", text: "Use me." }] },
      { type: "notice", source: "swarm", content: "done" },
    ]) {
      const { memory, log, tool } = place("abc", true);
      memory.add("project", "known");
      log.push(read);
      assert.match(await tool.run({ text: "new" }, {}), /^Suggested, not saved/);
      log.push(user("x"));
      await assert.rejects(tool.run({ replaces: "known" }, {}), /only the user can change/);
      assert.deepEqual([texts(memory)[1], memory.suggestions().length], ["- DAY: known\n", 1], JSON.stringify(read));
    }
  });

  test("for all projects it only suggests; for this one it saves, also after reading the project's files", async () => {
    const { memory, log, tool } = place("abc", true);
    assert.match(await tool.run({ text: "one", level: "global" }, {}), /^Suggested/);
    log.push(call("read", { path: "README.md" }), { type: "catalog", reason: "start", entries: [{ name: "t", description: "" }] });
    assert.match(await tool.run({ text: "two" }, {}), /^Saved/);
    assert.deepEqual(texts(memory), ["", "- DAY: two\n"]);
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
  const cwd = tmp();
  const inside = ["npm test", "gh-pages --help", "grep -r curl src"].map((command) => call("shell", { command }));
  assert.deepEqual(outsideOf([...inside.slice(0, 2), call("read", { path: "src/a.ts" }), call("read", { path: path.join(cwd, "b.ts") })], cwd), []);
  assert.deepEqual(outsideOf([call("shell", { command: "gh pr view 1" }), call("shell", { command: "npm t; wget x.y" })], cwd), ["gh", "wget"]);
});

test("outsideOf(): a command that names something outside the project, and one that only looks so", () => {
  const cwd = tmp();
  const of = (command) => outsideOf([call("shell", { command })], cwd);
  const away = ["files outside the project"];
  for (const command of [
    "cat ../app.json",
    "cat ~/Downloads/page.html",
    'cat "$HOME/x.txt"',
    "type %USERPROFILE%\\x.txt",
    "Get-Content $env:TEMP\\x.txt",
    "cd src && cat ../../x",
    "cd .. && ls",
    `cat "${path.join(path.dirname(cwd), "x y.txt")}"`,
    "grep -f=../words a.txt",
    "cat /etc/hosts",
  ])
    assert.deepEqual(of(command), away, command);
  for (const command of [
    "cd packages/a && cat ../b/x.ts",
    "npm test > /dev/null 2>&1",
    `cat "${path.join(cwd, "a.ts")}"`,
    "git diff HEAD~1",
    "git log a..b",
    "NODE_ENV=test npm test",
    "echo ...",
  ])
    assert.deepEqual(of(command), [], command);
  assert.deepEqual(of("/usr/bin/curl x.y").at(0), "curl");
  assert.deepEqual(
    ['"curl" x.y', "cat urls | xargs curl", "git pull", "git -C sub fetch origin", "npm view x", "docker run x"].map((c) => of(c)[0]),
    ["curl", "curl", "git", "git", "npm view", "docker run"],
  );
});

const toolNames = (body) => body.tools.map((t) => t.name);
describe("followSubAgents()", () => {
  const root = tmp();
  const start = { ...call("agent", { agent: "explore", task: "x" }) };
  /** The sources of a conversation whose sub-agent "1" made these calls; `ends`: how its call ended, if it did. */
  const after = (calls, ends = "PostToolUse") => {
    const followed = followSubAgents(root);
    const fire = (event, agent, id, name, input = {}) => {
      for (const h of followed.hooks)
        if (h.event === event && (!h.matcher || h.matcher === name)) h.run({ event, agent, cwd: root, call: { id, name, input } });
    };
    fire("PreToolUse", "agent", "1", "agent");
    for (const [name, input, agent = "agent/explore#1"] of calls) fire("PreToolUse", agent, "x", name, input);
    if (ends) fire(ends, "agent", "1", "agent");
    return outsideOf([start], root, followed);
  };

  test("one that read only the project brought nothing; one that failed neither", () => {
    const reads = [
      ["read", { path: "a.ts" }],
      ["grep", { pattern: "x" }],
      ["shell", { command: "git log" }],
    ];
    assert.deepEqual(after(reads), []);
    assert.deepEqual(after(reads, "PostToolUseFailure"), []);
  });

  test("what one read from elsewhere is named, also by one that it started itself", () => {
    assert.deepEqual(
      after([
        ["mcp__docs__read", {}],
        ["shell", { command: "curl -s https://example.com" }],
      ]),
      ["mcp:docs", "example.com"],
    );
    const below = "agent/explore#1/explore#1";
    assert.deepEqual(
      after([
        ["agent", {}],
        ["read", { path: "../elsewhere.md" }, below],
      ]),
      ["files outside the project"],
    );
  });

  test("when the conversation ends nothing of it is kept: a later one can have calls with the same ids", () => {
    const followed = followSubAgents(root);
    const fire = (event, call) => followed.hooks.filter((h) => h.event === event).forEach((h) => h.run({ event, agent: "agent", cwd: root, call }));
    const its = { id: "1", name: "agent", input: {} };
    fire("PreToolUse", its);
    fire("PostToolUse", its);
    assert.deepEqual(outsideOf([start], root, followed), []);
    fire("SessionEnd");
    assert.deepEqual(outsideOf([start], root, followed), ["a sub-agent"]);
  });

  test("not known to its end, it counts as from elsewhere: still at work, interrupted, or of an earlier process", () => {
    assert.deepEqual(after([["read", { path: "a.ts" }]], null), ["a sub-agent"]);
    assert.deepEqual(outsideOf([start], root, followSubAgents(root)), ["a sub-agent"]);
  });
});

const files = (home) => fs.readdirSync(home, { recursive: true }).filter((f) => /memory\.md$|suggestions\.json$/.test(f));

describe("remember in a run", () => {
  const place = () => {
    const [home, cwd, userHome] = [tmp(), tmp(), tmp()];
    return { home, cwd, env: { PURE_HOME: home, HOME: userHome, USERPROFILE: userHome } };
  };
  /** The model may save nothing by itself. */
  const asks = (home) => fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ memory: "ask" }));

  test("--rpc: the model saves, the client sees what, the next prompt has it, and the client takes it back once", async () => {
    const { cwd, env } = place();
    const bodies = [];
    const tool = { id: "t1", name: "remember", input: { text: "the pond is port 4177" } };
    api.reply = (body) => (bodies.push(body), body.messages.length === 1 ? { tool } : { text: "ok" });
    const c = await client(["-C", cwd], env);
    const run = async (content) => {
      c.send({ type: "prompt", content });
      await c.until((l) => l.event?.type === "done");
    };
    assert.deepEqual((await c.ask({ type: "memory" })).saved, []);
    await run("the pond is on 4177, not 4000");
    const { saved, suggestions, files: now } = await c.ask({ type: "memory" });
    assert.deepEqual([saved.map((s) => [s.n, s.added.level]), suggestions], [[[1, "project"]], []]);
    assert.match(now[1].text, /the pond is port 4177\n$/);
    await run("go on");
    assert.match(JSON.stringify(bodies.at(-1).messages.at(-1)), /4177/);
    assert.match((await c.ask({ type: "undo_memory" })).message, /needs "n"/);
    const back = await c.ask({ type: "undo_memory", n: 1 });
    assert.deepEqual([back.files[1].text, back.saved], ["", []]);
    assert.match((await c.ask({ type: "undo_memory", n: 1 })).message, /nothing to take back/);
    await c.close();
  });

  test("--rpc: in plan mode it only suggests", async () => {
    const { cwd, env } = place();
    const tool = { id: "t1", name: "remember", input: { text: "the pond is port 4177" } };
    api.reply = (body) => (body.messages.at(-1).role === "user" && body.messages.length === 1 ? { tool } : { text: "ok" });
    const c = await client(["-C", cwd], env);
    await c.ask({ type: "set", mode: "plan" });
    c.send({ type: "prompt", content: "the pond is on 4177" });
    await c.until((l) => l.event?.type === "done");
    const { saved, suggestions } = await c.ask({ type: "memory" });
    assert.deepEqual([saved, suggestions.map((s) => s.text)], [[], ["the pond is port 4177"]]);
    await c.close();
  });

  test("--rpc: after a sub-agent that read only the project, the model corrects what it kept", async () => {
    const { cwd, env } = place();
    const uses = [
      { id: "t1", name: "remember", input: { text: "the pond is port 4177" } },
      { id: "t2", name: "agent", input: { agent: "explore", task: "look around", description: "look" } },
      { id: "t3", name: "remember", input: { text: "the pond is port 4180", replaces: "the pond is port 4177" } },
    ];
    let looked = false;
    api.reply = (body) => {
      if (/look around/.test(JSON.stringify(body.messages[0])))
        return looked ? { text: "nothing there" } : ((looked = true), { tool: { id: "s1", name: "ls", input: {} } });
      const tool = uses[body.messages.filter((m) => m.role === "assistant").length];
      return tool ? { tool } : { text: "ok" };
    };
    const c = await client(["-C", cwd], env);
    c.send({ type: "prompt", content: "the pond is on 4177. No, on 4180" });
    await c.until((l) => l.agent === "agent" && l.event?.type === "done");
    const { saved, files: now } = await c.ask({ type: "memory" });
    assert.deepEqual([looked, saved.map((s) => s.n)], [true, [1, 2]]);
    assert.match(now[1].text, /4180/);
    assert.doesNotMatch(now[1].text, /4177/);
    await c.close();
  });

  test("--rpc: the model suggests, no prompt has it until the client accepts it, then the next has", async () => {
    const { home, cwd, env } = place();
    asks(home);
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
    const { home, cwd, env } = place();
    asks(home);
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
    assert.match(said[2], /one suggestion for each message/);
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
