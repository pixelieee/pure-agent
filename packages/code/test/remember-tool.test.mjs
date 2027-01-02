// The remember tool (session/remember-tool.ts) and the list of what it suggests (config/memory-suggestions.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { kept, suggested } from "../dist/commands/memory.js";
import { Memory } from "../dist/config/memory-set.js";
import { followSubAgents, outsideOf } from "../dist/session/outside.js";
import { rememberTool } from "../dist/session/remember-tool.js";
import { api, baseURL, client, jsonRun, tmp } from "./cli-harness.mjs";
import { startPure } from "./start-pure.mjs";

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
  const texts = (memory) => memory.read().map((f) => f.text.replace(/(?<=^- )\d{4}-\d\d-\d\d/gm, "DAY"));
  const numbers = (memory) => memory.saved().map((c) => c.n);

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
    assert.deepEqual(numbers(memory), [2], "the first can't be taken back now");
    assert.throws(() => memory.undo(1), /changed again since then/);
    memory.undo(2);
    assert.deepEqual(numbers(memory), [1]);
    memory.undo(1);
    assert.equal(texts(memory)[1], "");
  });

  test("a line that somebody took out does not stand in the way of the changes before it", async () => {
    const { memory, tool } = place("abc", true);
    await tool.run({ text: "one" }, {});
    await tool.run({ text: "two" }, {});
    const file = memory.read()[1].path;
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/.*two\n/, ""));
    assert.deepEqual(numbers(memory), [1]);
    assert.throws(() => memory.undo(), /"two" was changed again.*the next undo goes to the change before it/);
    assert.deepEqual(memory.undo().added.line.slice(14), "one");
    assert.throws(() => memory.undo(), /nothing to take back/);
    // The same through `forget` of --rpc.
    const { added } = memory.keep("project", { text: "three" });
    memory.remove(added);
    assert.deepEqual(numbers(memory), []);
  });

  test("the same line added, taken out and added again: only the last of the three can be taken back, then the one before", async () => {
    const { memory } = place("abc", true);
    memory.keep("project", { text: "x" });
    memory.keep("project", { replaces: "x" });
    memory.keep("project", { text: "x" });
    assert.deepEqual(numbers(memory), [3]);
    assert.throws(() => memory.undo(1), /changed again/);
    assert.equal(texts(memory)[1], "- DAY: x\n");
    for (const [n, text] of [
      [3, ""],
      [2, "- DAY: x\n"],
      [1, ""],
    ]) {
      memory.undo(n);
      assert.equal(texts(memory)[1], text);
    }
  });

  test("a line that was forgotten and written again is not put back twice", async () => {
    const { memory } = place("abc", true);
    memory.keep("project", { text: "x" });
    memory.keep("project", { text: "y", replaces: "x" });
    const file = memory.read()[1].path;
    fs.appendFileSync(file, "- x\n");
    memory.undo();
    assert.equal(texts(memory)[1], "- x\n");
  });

  test("undoing a replacement writes memory once, and a failed write loses neither line", (t) => {
    const { memory } = place("abc", true);
    for (const text of ["first", "port 4000", "last"]) memory.keep("project", { text });
    memory.keep("project", { text: "port 4100", replaces: "port 4000" });
    const [open, fsync, close] = [fs.openSync, fs.fsyncSync, fs.closeSync];
    const memoryFds = new Set();
    let writes = 0;
    let failAt = 1;
    const mocks = [
      t.mock.method(fs, "openSync", (file, ...rest) => {
        const fd = open(file, ...rest);
        if (String(file).includes("memory.md.")) memoryFds.add(fd);
        return fd;
      }),
      t.mock.method(fs, "fsyncSync", (fd) => {
        if (memoryFds.has(fd) && ++writes === failAt) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        return fsync(fd);
      }),
      t.mock.method(fs, "closeSync", (fd) => {
        memoryFds.delete(fd);
        return close(fd);
      }),
    ];
    try {
      assert.throws(() => memory.undo(), /ENOSPC/);
      assert.equal(texts(memory)[1], "- DAY: first\n- DAY: port 4100\n- DAY: last\n");
      assert.deepEqual(numbers(memory), [1, 3, 4]);
      writes = 0;
      failAt = 2;
      memory.undo();
      assert.equal(writes, 1);
      assert.equal(texts(memory)[1], "- DAY: first\n- DAY: port 4000\n- DAY: last\n");
    } finally {
      for (const m of mocks) m.mock.restore();
    }
    memory.keep("project", { replaces: "port 4000" });
    assert.equal(texts(memory)[1], "- DAY: first\n- DAY: last\n");
  });

  test("a line that is the user's is left alone, however it came there", async () => {
    const { memory, tool } = place("abc", true);
    memory.add("project", "by command");
    const file = memory.read()[1].path;
    fs.appendFileSync(file, "- by hand\n");
    const theirs = async (line) => {
      await assert.rejects(tool.run({ text: "x", replaces: line }, {}), /that line is the user's/);
      await assert.rejects(tool.run({ replaces: line }, {}), /only they change it/);
    };
    await theirs("by hand");
    await theirs("by command");
    assert.equal(texts(memory)[1], "- DAY: by command\n- by hand\n");
    // One of its own, reworded by hand with its date, and one that the user accepted.
    await tool.run({ text: "its own" }, {});
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("its own", "now mine"));
    await theirs("now mine");
    memory.accept(memory.suggest({ text: "accepted", level: "project", time: 0, outside: [] }).id);
    await theirs("accepted");
  });

  test("its own lines are known in a later session too; one that it took out and the user wrote again is the user's", async () => {
    const { home, cwd, memory, tool } = place("abc", true);
    await tool.run({ text: "port 1" }, {});
    const later = new Memory(home, cwd);
    later.keep("project", { text: "port 2", replaces: "port 1" });
    later.keep("project", { replaces: "port 2" });
    later.add("project", "port 2");
    assert.throws(() => later.keep("project", { replaces: "port 2" }), /that line is the user's/);
    later.keep("project", { text: "port 3" });
    const list = path.join(path.dirname(memory.read()[1].path), "by-model.json");
    assert.doesNotMatch(fs.readFileSync(list, "utf8"), /port/);
    fs.writeFileSync(list, "{");
    assert.throws(() => later.keep("project", { replaces: "port 3" }), /that line is the user's/, "when that can't be told");
  });

  test("what the model kept is the user's once they say or accept the same", async () => {
    const { memory, tool, log } = place("abc", true);
    for (const text of ["port 1", "port 2"]) await tool.run({ text }, {});
    assert.throws(() => memory.add("project", "port 1"), /says that already/);
    const { id } = memory.suggest({ text: "later 2", level: "project", time: 0, outside: [] });
    assert.throws(() => memory.accept(id, { text: "port 2" }), /says that already/);
    log.push(user("next"));
    for (const line of ["port 1", "port 2"]) await assert.rejects(tool.run({ replaces: line }, {}), /that line is the user's/);
  });

  test("a line is found by its exact words before the same words without a date", async () => {
    const { memory, tool, log } = place("abc", true);
    for (const text of ["2027-01-15: the release goes out", "the release goes out"]) await tool.run({ text }, {});
    await tool.run({ replaces: "2027-01-15: the release goes out" }, {});
    assert.equal(texts(memory)[1], "- DAY: the release goes out\n");
    for (const text of ["the talk", "2027-01-15: the talk"]) log.push(user("x")), await tool.run({ text, level: "global" }, {});
    await tool.run({ replaces: "2027-01-15: the talk" }, {});
    assert.deepEqual(says(memory), [["global", "the talk"]]);
  });

  test("when the list of suggestions can't be written: what was saved is said to be saved, and what was not is not", async (t) => {
    const { memory, tool, log } = place("abc", true);
    memory.suggest({ text: "tabs", level: "project", time: 0, session: "abc", outside: [] });
    memory.suggest({ text: "titles", level: "project", time: 0, session: "abc", outside: [] });
    memory.keep("project", { text: "titles" });
    const drop = t.mock.method(memory, "drop", () => {
      throw new Error("EPERM");
    });
    assert.match(await tool.run({ text: "spaces", replaces: "tabs" }, {}), /^Saved\..* still waits: tell the user to drop it\./);
    log.push(user("x"));
    await assert.rejects(tool.run({ replaces: "titles" }, {}), /Not changed: EPERM/);
    assert.equal(texts(memory)[1], "- DAY: titles\n- DAY: spaces\n");
    drop.mock.restore();
    assert.match(await tool.run({ replaces: "titles" }, {}), /^Done/);
    assert.deepEqual([says(memory), texts(memory)[1]], [[["project", "tabs"]], "- DAY: spaces\n"]);
  });

  test("a line of the model's that went and was written again by hand, to the letter, is the user's; one that undo puts back is the model's", async () => {
    const { memory } = place("abc", true);
    const { path: file } = memory.read()[1];
    const goes = [() => memory.keep("project", { replaces: "x" }), (added) => memory.remove(added), () => memory.undo()];
    for (const go of goes) {
      const { added } = memory.keep("project", { text: "x" });
      go(added);
      assert.equal(texts(memory)[1], "");
      fs.writeFileSync(file, `${added.line}\n`);
      assert.throws(() => memory.keep("project", { replaces: "x" }), /that line is the user's/);
      fs.writeFileSync(file, "");
    }
    memory.keep("project", { text: "y" });
    memory.keep("project", { text: "z", replaces: "y" });
    memory.undo();
    memory.keep("project", { replaces: "y" });
    assert.equal(texts(memory)[1], "");
    // The user said it again meanwhile: the undo has nothing to put back, and the line stays theirs.
    memory.keep("project", { text: "v" });
    memory.keep("project", { text: "w", replaces: "v" });
    const { n } = memory.saved().at(-1);
    memory.add("project", "v");
    memory.undo(n);
    assert.equal(texts(memory)[1], "- DAY: v\n");
    assert.throws(() => memory.keep("project", { replaces: "v" }), /that line is the user's/);
  });

  test("a level that is none is refused with what it can be", async () => {
    const { tool } = place("abc", true);
    for (const level of ["GLOBAL", null, ""]) await assert.rejects(tool.run({ text: "x", level }, {}), /`level` is "project" or "global"/);
  });

  test("the user hears which suggestion a new one stands for", async () => {
    const { memory } = place();
    const heard = [];
    const { run } = rememberTool(memory, () => ({ id: "abc", agent: { log: [user("hi")] } }), {
      root: tmp(),
      saves: () => false,
      told: (is, instead) => heard.push(suggested(is, instead)),
    });
    await run({ text: "tabs" }, {});
    await run({ text: "spaces", replaces: "tabs" }, {});
    assert.doesNotMatch(heard[0], /in the place of/);
    assert.match(heard[1], /\? "spaces", in the place of suggestion 1: "tabs" · \/memory accept 2 /);
  });

  test("a date that the model writes before the text is left out: the line has its own", async () => {
    const { memory, tool } = place("abc", true);
    await tool.run({ text: "2026-01-02: port 1" }, {});
    await tool.run({ text: "- 2026-01-02: port 2", replaces: "2026-01-02: port 1" }, {});
    assert.equal(texts(memory)[1], "- DAY: port 2\n");
    assert.doesNotMatch(memory.read()[1].text, /2026-01-02/);
    const today = memory.read()[1].text.slice(2, 12);
    await tool.run({ text: `${today}: port 3`, replaces: `${today}: port 2` }, {});
    assert.equal(texts(memory)[1], "- DAY: port 3\n");
  });

  test("it takes back or corrects what it suggested and nobody accepted yet", async () => {
    const { memory, log, tool } = place("abc", true);
    await tool.run({ text: "titles in English", level: "global" }, {});
    await tool.run({ text: "titles in German", replaces: "titles in English", level: "global" }, {});
    log.push(user("next"));
    assert.deepEqual(
      memory.suggestions().map((s) => s.text),
      ["titles in German"],
    );
    assert.match(await tool.run({ replaces: "titles in German", level: "global" }, {}), /^Done/);
    assert.deepEqual([memory.suggestions(), texts(memory)], [[], ["", ""]]);
    await tool.run({ text: "titles in French", level: "global" }, {});
    assert.match(
      await tool.run({ text: "here: titles in Dutch", replaces: "titles in French", level: "project" }, {}),
      /^Saved/,
      "now for this project",
    );
    assert.deepEqual([memory.suggestions(), texts(memory)[1]], [[], "- DAY: here: titles in Dutch\n"]);
  });

  test("a date that is what the text is about stays, and the line is found by it", async () => {
    const { memory, tool } = place("abc", true);
    await tool.run({ text: "2027-01-15: the release goes out" }, {});
    assert.equal(texts(memory)[1], "- DAY: 2027-01-15: the release goes out\n");
    await tool.run({ text: "2027-02-01: the release goes out", replaces: "2027-01-15: the release goes out" }, {});
    assert.equal(texts(memory)[1], "- DAY: 2027-02-01: the release goes out\n");
    await tool.run({ replaces: memory.read()[1].text.trim() }, {});
    assert.equal(texts(memory)[1], "");
  });

  const says = (memory) => memory.suggestions().map((s) => [s.level, s.text]);

  test("a correction that is refused leaves the suggestion as it was", async () => {
    const { memory, log, tool, told } = place("abc", true);
    await tool.run({ text: "titles in English", level: "global" }, {});
    const refused = (input, why) => assert.rejects(tool.run({ replaces: "titles in English", ...input }, {}), why);
    await refused({ text: "x".repeat(501) }, /over 500/);
    await refused({ text: "the password is hunter2" }, /looks like a key/);
    for (const text of ["a", "b", "c"]) await tool.run({ text }, {});
    await refused({ text: "d", level: "project" }, /3 changes for each message/);
    assert.deepEqual(says(memory), [["global", "titles in English"]]);
    // Corrections count too.
    await tool.run({ text: "titles 2", replaces: "titles in English" }, {});
    await tool.run({ text: "titles 3", replaces: "titles 2" }, {});
    await assert.rejects(tool.run({ text: "titles 4", replaces: "titles 3" }, {}), /3 times for each message/);
    await tool.run({ replaces: "titles 3" }, {});
    await assert.rejects(tool.run({ text: "titles 5", level: "global" }, {}), /3 times for each message/);
    assert.equal(told.length, 6);
    log.push(user("next"));
    await tool.run({ text: "titles 5", level: "global" }, {});
    assert.deepEqual(says(memory), [["global", "titles 5"]]);
  });

  test("a corrected suggestion for all projects is one for all projects still", async () => {
    const { memory, tool } = place("abc", true);
    await tool.run({ text: "titles in English", level: "global" }, {});
    assert.match(await tool.run({ text: "titles in German", replaces: "titles in English" }, {}), /^Suggested/);
    assert.deepEqual([says(memory), texts(memory)], [[["global", "titles in German"]], ["", ""]]);
  });

  test("what another conversation suggested is not its to take back", async () => {
    const { memory, tool, reset } = place(null, true);
    memory.suggest({ text: "theirs", level: "global", time: 1, session: "xyz", outside: [] });
    await tool.run({ text: "mine", level: "global" }, {});
    await assert.rejects(tool.run({ replaces: "theirs" }, {}), /no line that says this/);
    reset();
    await assert.rejects(tool.run({ replaces: "mine" }, {}), /no line that says this/);
    assert.deepEqual(says(memory), [
      ["global", "theirs"],
      ["global", "mine"],
    ]);
    // A saved one that is opened again knows its own.
    const later = place("xyz", true);
    later.memory.suggest({ text: "theirs", level: "global", time: 1, session: "xyz", outside: [] });
    assert.match(await later.tool.run({ replaces: "theirs" }, {}), /^Done/);
  });

  test("forgetting what waits: the same words in memory go too, or it says that they are there", async () => {
    const one = place("abc", true);
    await one.tool.run({ text: "titles in English", level: "global" }, {});
    one.memory.keep("project", { text: "titles in English" });
    assert.match(await one.tool.run({ replaces: "titles in English" }, {}), /^Done.*memory does not say it/);
    assert.deepEqual([says(one.memory), texts(one.memory)], [[], ["", ""]]);
    assert.equal(one.told.length, 2, "the user hears of the line that went");

    for (const [there, saves] of [
      ["global", true],
      ["project", false],
    ]) {
      const p = place("abc", saves);
      await p.tool.run({ text: "tabs", level: there === "global" ? "project" : "global" }, {});
      if (saves) p.memory.undo(), p.memory.suggest({ text: "tabs", level: "project", time: 1, session: "abc", outside: [] });
      p.memory.add(there, "tabs");
      assert.match(
        await p.tool.run({ replaces: "tabs" }, {}),
        new RegExp(`no longer waits. But memory for ${there === "global" ? "all projects" : "this project"} says the same`),
      );
      assert.deepEqual(says(p.memory), []);
      assert.equal(
        p.memory
          .read()
          .map((f) => f.text)
          .join("")
          .includes("tabs"),
        true,
      );
    }

    const hand = place("abc", true);
    await hand.tool.run({ text: "tabs", level: "global" }, {});
    hand.memory.add("project", "x");
    fs.appendFileSync(hand.memory.read()[1].path, "- tabs\n");
    assert.match(await hand.tool.run({ replaces: "tabs" }, {}), /But memory for this project says the same/);

    const corrected = place("abc", true);
    await corrected.tool.run({ text: "tabs", level: "global" }, {});
    corrected.memory.add("project", "tabs");
    assert.match(await corrected.tool.run({ text: "spaces", replaces: "tabs" }, {}), /^Suggested.*Memory for this project still says the old words/);
  });

  test("a full file: a line of fewer characters but more bytes does not get in", async () => {
    const { memory, tool } = place("abc", true);
    memory.keep("project", { text: "x".repeat(100) });
    const file = memory.read()[1].path;
    fs.appendFileSync(file, `${"y".repeat(4096 - fs.statSync(file).size - 1)}\n`);
    await assert.rejects(tool.run({ text: "\u6c34".repeat(60), replaces: "x".repeat(100) }, {}), /is full, by \d+ bytes/);
    await tool.run({ text: "short", replaces: "x".repeat(100) }, {});
  });

  test("corrects a line, and takes one out; what was there comes back", async () => {
    const { memory, log, told, tool } = place("abc", true);
    for (const text of ["first", "the port is 4000", "last"]) memory.keep("project", { text });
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

  test("in the terminal: plan mode only suggests, and out of it the model saves again", { timeout: 60_000 }, async (t) => {
    const { home, cwd, env } = place();
    fs.writeFileSync(path.join(home, "config.json"), JSON.stringify({ mode: "plan" }));
    api.reply = (body) => {
      const text = JSON.stringify(body.messages.at(-1).content).includes("second task") ? "kept later" : "kept in plan mode";
      return JSON.stringify(body.messages.at(-1)).includes("tool_result")
        ? { text: "all done" }
        : { tool: { id: `t${text.length}`, name: "remember", input: { text } } };
    };
    const terminal = `Object.assign(process.stdin, { isTTY: true, setRawMode() {} }); Object.assign(process.stdout, { isTTY: true, columns: 200, rows: 40 });`;
    const child = startPure(["-C", cwd, "--model", "test-model"], {
      nodeArgs: ["--import", `data:text/javascript,${encodeURIComponent(terminal)}`],
      signal: t.signal,
      env: { ...env, ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: baseURL, OPENAI_BASE_URL: "", TERM: "xterm-256color", COLORFGBG: "15;0" },
    });
    child.on("error", () => {}); // the test ran out of time
    const closed = new Promise((resolve) => child.on("close", resolve));
    let out = "";
    let look = () => {};
    for (const s of [child.stdout, child.stderr]) s.on("data", (d) => ((out += d), look()));
    const shows = (re) =>
      new Promise((resolve, reject) => {
        look = () => re.test(out) && resolve();
        void closed.then(() => reject(new Error(`pure ended: ${out}`)));
        look();
      });
    /** Text and Enter in one piece would be a paste. */
    const send = async (text) => {
      child.stdin.write(text);
      await shows(new RegExp(text));
      child.stdin.write("\r");
    };
    try {
      await shows(/proposes a plan/);
      await send("first task");
      await shows(/kept in plan mode[\s\S]*all done/);
      const memory = new Memory(home, cwd);
      assert.deepEqual([memory.read()[1].text, memory.suggestions().map((s) => s.text)], ["", ["kept in plan mode"]]);
      out = "";
      child.stdin.write("\x1b[Z");
      await shows(/auto/);
      out = "";
      await send("second task");
      await shows(/kept later[\s\S]*all done/);
      assert.match(memory.read()[1].text, /: kept later\n$/);
    } finally {
      child.kill();
      await closed;
    }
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
    assert.deepEqual([looked, saved.map((s) => s.n)], [true, [2]], "the first is in the second: it comes back when that is taken back");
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
