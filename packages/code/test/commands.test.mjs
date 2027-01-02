import assert from "node:assert/strict";
import path from "node:path";
import readline from "node:readline";
import { PassThrough, Writable } from "node:stream";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, test } from "node:test";

const dist = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist");
const { COMMANDS, closest, commonPrefix, complete, matchCommands, parseLine, typedName } = await import(
  pathToFileURL(path.join(dist, "commands/parse.js")).href
);
const { attachMenu } = await import(pathToFileURL(path.join(dist, "modes/interactive/menu.js")).href);

describe("slash commands", () => {
  test("the menu shows while a command name is typed, and only then", () => {
    assert.equal(typedName("/"), "");
    assert.equal(typedName("/Mo"), "mo");
    for (const line of ["", "hi", "/model x", "//m", "/ m", "/模型", "/src/a"]) assert.equal(typedName(line), null, line);
  });

  test("matching by prefix", () => {
    assert.equal(matchCommands("").length, COMMANDS.length);
    assert.deepEqual(
      matchCommands("e").map((c) => c.name),
      ["effort", "exit"],
    );
    assert.deepEqual(
      matchCommands("ST").map((c) => c.name),
      ["status"],
    );
    assert.deepEqual(matchCommands("x"), []);
  });

  test("Tab completes a unique match, or the common prefix", () => {
    assert.deepEqual(complete("/mo"), [["/model "], "/mo"], "a command with an argument gets a space");
    assert.deepEqual(complete("/ne"), [["/new"], "/ne"]);
    assert.deepEqual(complete("/e"), [["/effort", "/exit"], "/e"], "plain terminals: readline lists them on a second Tab");
    assert.deepEqual(complete("/e", true), [["/e"], "/e"], "with the live menu: no list printed over it");
    assert.deepEqual(complete("/"), [COMMANDS.map((c) => `/${c.name}`), "/"]);
    assert.deepEqual(complete("/zz"), [[], "/zz"]);
    assert.deepEqual(complete("hello"), [[], "hello"]);
    assert.deepEqual(complete("/model x"), [[], "/model x"]);
    assert.equal(commonPrefix(["/effort", "/exit"]), "/e");
    assert.equal(commonPrefix([]), "");
  });

  test("parsing a submitted line", () => {
    assert.deepEqual(parseLine("  /model  deepseek-v4-pro "), { kind: "command", name: "model", arg: "deepseek-v4-pro" });
    assert.deepEqual(parseLine("/HELP"), { kind: "command", name: "help", arg: "" });
    assert.deepEqual(parseLine("/quit"), { kind: "command", name: "exit", arg: "" }, "an alias runs its command");
    assert.deepEqual(parseLine("/clear"), { kind: "command", name: "new", arg: "" });
    // Escapes and paths go to the model as typed.
    // "//" escapes: one slash is removed.
    assert.deepEqual(parseLine("//model is a command"), { kind: "prompt", text: "/model is a command" });
    assert.deepEqual(parseLine("  //"), { kind: "prompt", text: "/" });
    assert.deepEqual(parseLine("/ model"), { kind: "prompt", text: "/ model" });
    assert.deepEqual(parseLine("/src/app.ts fails to build"), { kind: "prompt", text: "/src/app.ts fails to build" });
    assert.deepEqual(parseLine("解释一下 /model"), { kind: "prompt", text: "解释一下 /model" });
    // Unknown words are never sent to the model.
    assert.deepEqual(parseLine("/mdoel x"), { kind: "unknown", word: "/mdoel", suggestion: "model" });
    assert.deepEqual(parseLine("/stat"), { kind: "unknown", word: "/stat", suggestion: "status" });
    assert.deepEqual(parseLine("/frobnicate"), { kind: "unknown", word: "/frobnicate", suggestion: undefined });
    assert.deepEqual(parseLine("/模型"), { kind: "unknown", word: "/模型", suggestion: undefined });
    assert.equal(parseLine("/").kind, "unknown");
    assert.equal(closest("exti"), "exit");
  });
});

/** A readline session on a fake terminal, with the menu attached. */
function fakeTerminal(columns = 80) {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  const output = new Writable({ write: (chunk, _enc, cb) => ((screen.out += chunk), cb()) });
  output.isTTY = true;
  output.columns = columns;
  const screen = { out: "" };
  const rl = readline.createInterface({ input, output, terminal: true, completer: (l) => complete(l, true) });
  const menu = attachMenu(rl, { input, output }, { name: (s) => s, desc: (s) => s });
  const lines = [];
  rl.on("line", (l) => lines.push(l));
  menu.enabled = true;
  rl.setPrompt("› ");
  rl.prompt();
  // The menu draws after readline has handled the key; Tab completion lands a few ticks later.
  const type = async (s) => {
    screen.out = "";
    input.write(s);
    for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
  };
  return { rl, menu, input, screen, lines, type };
}

describe("live command menu", () => {
  test("typing / lists every command, and typing narrows it", async () => {
    const t = fakeTerminal();
    await t.type("/");
    assert.equal(t.menu.shown, COMMANDS.length);
    assert.doesNotMatch(t.screen.out, /… \d+ more/);
    assert.match(t.screen.out, /\/model \[id\] +list the models/);
    // Drawn below the line, then the cursor goes back up to the end of "› /".
    assert.ok(t.screen.out.startsWith("/\r\n\x1b[J"), JSON.stringify(t.screen.out)); // readline echoes "/", then the menu
    assert.ok(t.screen.out.endsWith(`\x1b[${COMMANDS.length}A\r\x1b[3C`), JSON.stringify(t.screen.out));
    await t.type("mo");
    assert.equal(t.menu.shown, 1);
    assert.match(t.screen.out, /\/model/);
    assert.doesNotMatch(t.screen.out, /\/help/);
    await t.type("x");
    assert.equal(t.menu.shown, 0, "no match: erased");
    t.rl.close();
  });

  test("Tab completes and the menu follows; Esc and Enter erase it", async () => {
    const t = fakeTerminal();
    await t.type("/st");
    assert.equal(t.menu.shown, 1);
    await t.type("\t");
    assert.equal(t.rl.line, "/status");
    assert.equal(t.menu.shown, 1);
    t.input.emit("keypress", "\x1b", { name: "escape", sequence: "\x1b" });
    assert.equal(t.menu.shown, 0);
    await t.type("");
    assert.equal(t.menu.shown, 0, "stays away after Esc until the line changes");
    await t.type("\x7f"); // backspace
    assert.equal(t.menu.shown, 1);
    await t.type("\r");
    assert.equal(t.menu.shown, 0);
    assert.ok(t.screen.out.indexOf("\x1b[J") < t.screen.out.indexOf("\r\n", 1), "erased before readline moves to the next line");
    assert.deepEqual(t.lines, ["/statu"]);
    await t.type("/mo\t");
    assert.equal(t.rl.line, "/model ", "a unique match completes in full");
    assert.equal(t.menu.shown, 0);
    t.rl.close();
  });

  test("rows are clipped to the window, so none wraps (16 columns)", async () => {
    const t = fakeTerminal(16);
    await t.type("/");
    const menu = t.screen.out.slice(t.screen.out.indexOf("\x1b[J") + 3, t.screen.out.lastIndexOf(`\x1b[${COMMANDS.length}A`));
    const rows = menu.replace(/\x1b\[\d*[A-Za-z]/g, "").split("\r\n");
    assert.equal(rows.length, COMMANDS.length);
    for (const row of rows) assert.ok(row.length <= 15, JSON.stringify(row));
    assert.ok(t.screen.out.endsWith(`\x1b[${COMMANDS.length}A\r\x1b[3C`), "the cursor goes back exactly as many rows as were drawn");
    t.rl.close();
  });

  test("other text, CJK included, is left alone, and so is a disabled menu", async () => {
    const t = fakeTerminal();
    await t.type("你好 /model");
    assert.equal(t.rl.line, "你好 /model");
    assert.equal(t.menu.shown, 0);
    await t.type("\r");
    await t.type("/模型");
    assert.equal(t.rl.line, "/模型");
    assert.equal(t.menu.shown, 0);
    await t.type("\r");
    t.menu.enabled = false;
    await t.type("/");
    assert.equal(t.menu.shown, 0);
    assert.deepEqual(t.lines, ["你好 /model", "/模型"]);
    t.rl.close();
  });
});
