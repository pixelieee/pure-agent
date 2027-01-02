// The slash command registry: one object per command, the same for every mode.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { COMMANDS, findCommand, runCommand } from "../dist/commands/index.js";
import { suggested } from "../dist/commands/memory.js";
import { Memory } from "../dist/config/memory-set.js";
import { tmp } from "./cli-harness.mjs";

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

/** Output that records what a command printed and noted. */
function recorder() {
  const printed = [];
  const notes = [];
  return { printed, notes, out: { print: (...l) => printed.push(...l.map(plain)), note: (text, tone = "muted") => notes.push([tone, text]) } };
}

const fakeCtx = (over = {}) => ({
  opt: {},
  allowed: new Set(["read"]),
  session: {
    resets: 0,
    reset() {
      this.resets++;
    },
    agent: { tools: [{ name: "read", permission: "read", description: "Read a file.\nMore." }] },
  },
  ...over,
});

describe("command registry", () => {
  test("every command has a unique name and a summary; the menu order is fixed", () => {
    assert.deepEqual(
      COMMANDS.map((c) => c.name),
      [
        "help",
        "model",
        "effort",
        "provider",
        "view",
        "narrate",
        "status",
        "tools",
        "shells",
        "skills",
        "memory",
        "remember",
        "mcp",
        "hooks",
        "review",
        "swarm",
        "compact",
        "btw",
        "new",
        "resume",
        "rename",
        "exit",
      ],
    );
    for (const c of COMMANDS) assert.ok(c.summary && typeof c.run === "function", c.name);
    assert.deepEqual(
      COMMANDS.filter((c) => c.whileBusy).map((c) => c.name),
      ["help", "view", "narrate", "status", "tools", "shells", "skills", "memory", "remember", "mcp", "hooks", "swarm", "btw", "rename", "exit"],
    );
  });

  test("/memory: each file with its path and size, what is wrong with it, and whether it is off", () => {
    const { printed, out } = recorder();
    const files = [
      { level: "global", path: "/pure/memory.md", text: "a", bytes: 5000, given: "a", problem: "is over 4,096 bytes" },
      { level: "project", path: "/pure/projects/x\x1b[2J/memory.md", text: "", bytes: 0, given: "" },
    ];
    findCommand("memory").run(
      { out, memory: { off: "--no-context-files", read: () => files, suggestions: () => [], suggestionsProblem: () => "x.json is broken" } },
      "",
    );
    const said = printed.join("\n");
    assert.match(said, /memory is off: --no-context-files/);
    assert.match(said, /suggested can't be shown: x\.json is broken/);
    assert.match(said, /all projects 5,000 bytes · \/pure\/memory\.md\n +it is over 4,096 bytes/);
    assert.match(said, /this project empty · /);
    assert.ok(!said.includes("\x1b"), "control characters are made visible");
    assert.match(said, /edit the files in any editor/);
  });

  test("/remember writes for this project, or with --global for all; /memory undo takes it out", async () => {
    const [home, cwd] = [tmp(), tmp()];
    const memory = new Memory(home, cwd);
    const say = (name, arg) => {
      const { printed, out } = recorder();
      findCommand(name).run({ out, memory }, arg);
      return printed.join("\n");
    };
    const texts = () => memory.read().map((f) => f.text.replace(/\d{4}-\d\d-\d\d/, "DAY"));
    assert.match(say("remember", ""), /^\/remember \[--global\] <text>/);
    assert.match(say("remember", "--global"), /^\/remember \[--global\] <text>/);
    assert.deepEqual(texts(), ["", ""]);
    assert.match(say("remember", "port 4000"), /^remembered for this project: - \d{4}-\d\d-\d\d: port 4000\n\/memory undo/);
    assert.match(say("remember", "--global short answers"), /^remembered for all projects: /);
    assert.deepEqual(texts(), ["- DAY: short answers\n", "- DAY: port 4000\n"]);
    assert.match(say("remember", "--globally is a word"), /this project/);
    assert.match(say("memory", "undo"), /^taken out again: .*--globally is a word$/);
    assert.match(say("remember", "the password is hunter2"), /^not saved: this looks like a key/);
    assert.match(say("memory", "drop"), /\/memory undo/);
    assert.deepEqual(texts(), ["- DAY: short answers\n", "- DAY: port 4000\n"]);
    assert.match(say("memory", "undo"), /^taken out again: .*short answers$/);
    assert.match(say("memory", "undo"), /^taken out again: .*port 4000$/);
    assert.match(say("memory", "undo"), /nothing to take back/);
    assert.deepEqual(texts(), ["", ""]);
  });

  test("/memory lists what is suggested with where it comes from; accept, also with other words, and drop", () => {
    const memory = new Memory(tmp(), tmp());
    const say = (arg) => {
      const { printed, out } = recorder();
      findCommand("memory").run({ out, memory }, arg);
      return printed.join("\n");
    };
    const time = new Date(2026, 0, 5).getTime();
    const texts = () => memory.read().map((f) => f.text.replace(/\d{4}-\d\d-\d\d/, "DAY"));
    for (const [i, text] of ["one", "two", "three", "four"].entries())
      memory.suggest({ level: "project", text, time, session: "abc", outside: i ? [] : ["mcp:do\x1b[2Jcs"] });
    const said = say("");
    assert.match(
      said,
      /suggested, not saved\n {2}1 {2}one\n +this project · 2026-01-05 · session abc · after reading mcp:do\^\[\[2Jcs\n {2}2 {2}two\n/,
    );
    assert.match(say("accept 1"), /^remembered for this project: .*: one\n/);
    assert.match(say("accept 2 --global 2 of them"), /^remembered for all projects: .*: 2 of them\n/);
    assert.match(say("drop 3"), /^dropped: three$/);
    assert.match(say("drop 3"), /no suggestion 3 waits/);
    for (const arg of ["accept", "accept x", "drop", "drop 4 please", "no"]) assert.match(say(arg), /\/memory accept <n>/, arg);
    assert.deepEqual(texts(), ["- DAY: 2 of them\n", "- DAY: one\n"]);
    assert.deepEqual(
      memory.suggestions().map((s) => s.text),
      ["four"],
    );
    assert.equal(
      suggested({ id: 4, level: "global", text: "a\u200bb", time, outside: ["example.com"] }),
      'Remember for all projects? "a\\u200bb" (after reading example.com) · /memory accept 4 · /memory drop 4',
    );
  });

  test("/status names the memory files in use, apart from the instruction files", () => {
    const { printed, out } = recorder();
    const file = (path, more) => ({ path, scope: "user", text: "secret", bytes: 100, hash: path, ...more });
    const memory = { kind: "memory" };
    const log = [
      {
        type: "instructions",
        reason: "start",
        skipped: [],
        files: [file("/r/AGENTS.md"), file("/pure/memory.md", memory), file("/pure/gone.md", memory)],
      },
      {
        type: "instructions",
        reason: "change",
        skipped: [],
        files: [file("/pure/memory.md", { ...memory, bytes: 5000, truncated: true })],
        removed: ["/pure/gone.md"],
      },
    ];
    const session = {
      label: "m",
      providerName: "openai",
      providers: {},
      stats: () => ({ tasks: 0, turns: 0 }),
      side: { stats: { count: 0 } },
      agent: { log },
    };
    const ctx = fakeCtx({ session, out, env: {}, mcp: { set: { defs: [] } } });
    findCommand("status").run(ctx, "");
    const said = printed.join("\n");
    assert.match(
      said,
      /AGENTS\.md +1 file · 100 bytes\n +\/r\/AGENTS\.md\nmemory +1 file · 5k bytes · 1 over the limit, not given in full\n +\/pure\/memory\.md\n/,
    );
    assert.ok(!said.includes("secret") && !said.includes("gone.md"));
    // A compaction reads all files again: what it doesn't name is no longer in use.
    log.push({ type: "instructions", reason: "compact", skipped: [], files: [file("/r/AGENTS.md")] });
    printed.length = 0;
    findCommand("status").run(ctx, "");
    assert.match(printed.join("\n"), /AGENTS\.md +1 file/);
    assert.ok(!printed.join("\n").includes("memory"));
  });

  test("a front end with pickers takes over the commands that have one", () => {
    const opened = [];
    const ui = {
      help: () => opened.push("help"),
      pickSession: () => opened.push("session"),
      pickModel: () => opened.push("model"),
      pickEffort: () => opened.push("effort"),
      view: (a) => opened.push(`view ${a}`),
    };
    for (const [name, arg] of [
      ["help", ""],
      ["resume", ""],
      ["model", ""],
      ["effort", ""],
      ["view", "thinking hide"],
    ])
      assert.equal(findCommand(name).open(ui, arg), true, name);
    assert.deepEqual(opened, ["help", "session", "model", "effort", "view thinking hide"]);
    // With an argument, or without the picker, the command runs as in the plain prompt.
    assert.equal(findCommand("model").open(ui, "gpt-x"), false);
    assert.equal(findCommand("resume").open(ui, "2"), false);
    for (const name of ["help", "resume", "model", "effort", "view"]) assert.equal(findCommand(name).open({}, ""), false, name);
  });

  test("running: /new (and /clear) notes, /exit (and /quit) quits, tools and view print", async () => {
    const ctx = fakeCtx();
    let r = recorder();
    assert.equal(await runCommand(ctx, r.out, "clear", ""), true);
    assert.equal(ctx.session.resets, 1);
    assert.deepEqual(r.notes, [["muted", "new conversation · the last one is in /resume"]]);
    assert.equal(await runCommand(ctx, r.out, "quit", ""), false);
    r = recorder();
    await runCommand(ctx, r.out, "tools", "");
    assert.deepEqual(r.printed, ["read        read   Read a file."]);
    r = recorder();
    await runCommand(fakeCtx({ opt: { "no-thinking": true } }), r.out, "view", "");
    assert.deepEqual(r.printed, ["thinking is off (--no-thinking)"]);
    r = recorder();
    await runCommand(ctx, r.out, "help", "");
    assert.match(r.printed[0], /^ {2}\/help +list commands[\s\S]*\/model \[id\][\s\S]*\/\/text sends \/text/);
  });
});
