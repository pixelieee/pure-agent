// The slash command registry: one object per command, the same for every mode.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { COMMANDS, findCommand, runCommand } from "../dist/commands/index.js";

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
      ["help", "model", "effort", "thinking", "tools", "status", "resume", "rename", "reset", "clear", "exit", "quit"],
    );
    for (const c of COMMANDS) assert.ok(c.summary && typeof c.run === "function", c.name);
    assert.deepEqual(
      COMMANDS.filter((c) => c.whileBusy).map((c) => c.name),
      ["help", "thinking", "tools", "status", "rename", "exit", "quit"],
    );
  });

  test("a front end with pickers takes over the commands that have one", () => {
    const opened = [];
    const ui = {
      help: () => opened.push("help"),
      pickSession: () => opened.push("session"),
      pickModel: () => opened.push("model"),
      pickEffort: () => opened.push("effort"),
      thinking: (a) => opened.push(`thinking ${a}`),
    };
    for (const [name, arg] of [
      ["help", ""],
      ["resume", ""],
      ["model", ""],
      ["effort", ""],
      ["thinking", "hide"],
    ])
      assert.equal(findCommand(name).open(ui, arg), true, name);
    assert.deepEqual(opened, ["help", "session", "model", "effort", "thinking hide"]);
    // With an argument, or without the picker, the command runs as in the plain prompt.
    assert.equal(findCommand("model").open(ui, "gpt-x"), false);
    assert.equal(findCommand("resume").open(ui, "2"), false);
    for (const name of ["help", "resume", "model", "effort", "thinking"]) assert.equal(findCommand(name).open({}, ""), false, name);
  });

  test("running: reset notes, exit quits, tools and thinking print", async () => {
    const ctx = fakeCtx();
    let r = recorder();
    assert.equal(await runCommand(ctx, r.out, "clear", ""), true);
    assert.equal(ctx.session.resets, 1);
    assert.deepEqual(r.notes, [["muted", "conversation cleared"]]);
    assert.equal(await runCommand(ctx, r.out, "quit", ""), false);
    r = recorder();
    await runCommand(ctx, r.out, "tools", "");
    assert.deepEqual(r.printed, ["read        read   Read a file."]);
    r = recorder();
    await runCommand(fakeCtx({ opt: { "no-thinking": true } }), r.out, "thinking", "");
    assert.deepEqual(r.printed, ["thinking is off (--no-thinking)"]);
    r = recorder();
    await runCommand(ctx, r.out, "help", "");
    assert.match(r.printed[0], /^ {2}\/help +list commands[\s\S]*\/model \[id\][\s\S]*\/\/text sends \/text/);
  });
});
