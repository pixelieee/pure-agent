import assert from "node:assert/strict";
import { describe, test } from "node:test";
import xterm from "@xterm/headless";
import { Completer, createTheme, Editor, fuzzy, glyphs, KeyDecoder, ListState, renderList, Screen, stringWidth, stripAnsi } from "../dist/index.js";

const theme = createTheme("dark", 3);
const look = { theme, glyphs: glyphs("unicode") };
const COMMANDS = [
  { name: "help", description: "list commands and how to send text that starts with /" },
  { name: "model", args: "[id]", description: "show the model, or switch it for the next task" },
  { name: "effort", args: "[level]", description: "show the effort, or set it: low, medium, high, xhigh, max" },
  { name: "tools", description: "list the tools the agent can use" },
  { name: "status", description: "session settings, endpoint and whether credentials are set" },
  { name: "new", description: "start an empty session", aliases: ["clear", "reset"] },
  { name: "mode", args: "[ask|edits|plan]", description: "how much the agent may do without asking" },
  { name: "exit", description: "quit" },
];

function setup(commands = COMMANDS) {
  const editor = new Editor({ ...look });
  const menu = new Completer(editor, { look, commands: () => commands });
  const feed = (bytes) => {
    const d = new KeyDecoder("linux");
    let r;
    for (const e of [...d.feed(bytes), ...d.flush()]) r = menu.handle(e);
    return r;
  };
  const view = (width = 80) => menu.render(width).map(stripAnsi);
  return { editor, menu, feed, view };
}

describe("tui list", () => {
  test("selection wraps, pages stop at the ends, the window follows", () => {
    const s = new ListState(3);
    s.reset(10);
    s.move(-1);
    assert.deepEqual([s.selected, s.top], [9, 7]);
    s.move(1);
    assert.deepEqual([s.selected, s.top], [0, 0]);
    s.page(1);
    s.page(1);
    s.page(1);
    s.page(1);
    assert.deepEqual([s.selected, s.top], [9, 7]);
    s.reset(2, 5);
    assert.equal(s.selected, 1);
  });

  test("rows: marker, padded labels, muted tag, cut descriptions, counters", () => {
    const s = new ListState(2);
    const rows = [
      { label: "alpha", description: "the first letter of the Greek alphabet", tag: "(current)" },
      { label: "beta-longer", description: "second" },
      { label: "gamma", description: "third" },
    ];
    s.reset(3);
    const out = renderList(rows, s, 50, look, { numbered: true }).map(stripAnsi);
    assert.deepEqual(out, ["", "  ❯ 1. alpha (current)  the first letter of the G…", "    2. beta-longer      second", "       ↓ 1 more"]);
    for (const l of out) assert.ok(stringWidth(l) <= 50);
    assert.equal(
      stripAnsi(renderList(rows, s, 34, look)[1]),
      "  ❯ alpha          the first lett…",
      "the tag goes first when the label column is short",
    );
    s.move(2);
    assert.deepEqual(renderList(rows, s, 40, look).map(stripAnsi).at(0), "    ↑ 1 more");
    assert.deepEqual(renderList([], s, 40, look).map(stripAnsi), ["    no matches"]);
  });

  test("fuzzy prefers prefixes, word starts and runs", () => {
    assert.equal(fuzzy("xyz", "model"), null);
    assert.deepEqual(fuzzy("mo", "model").positions, [0, 1]);
    assert.ok(fuzzy("mo", "model").score > fuzzy("mo", "remote").score);
    assert.ok(fuzzy("ed", "src/editor.ts").score > fuzzy("ed", "src/screen-data.ts").score);
    assert.deepEqual(fuzzy("sct", "src/complete.ts").positions, [0, 4, 13]);
  });
});

describe("tui slash menu", () => {
  test("/ opens all commands, 6 rows, a counter and the hint row", () => {
    const { feed, view, menu } = setup();
    feed("/");
    assert.ok(menu.open);
    const v = view();
    assert.equal(v.length, 9);
    assert.equal(v[0], "");
    assert.equal(v[1], "  ❯ /help                   list commands and how to send text that starts with…");
    assert.equal(v[2], "    /model [id]             show the model, or switch it for the next task");
    assert.equal(v[7], "    ↓ 2 more");
    assert.equal(v[8], "  ↑↓ select · tab complete · enter run · esc close");
  });

  test("typing narrows fuzzily; aliases match; no match says so", () => {
    const { feed, view } = setup();
    feed("/mo");
    assert.deepEqual(
      view()
        .slice(0, 2)
        .map((l) => l.trim().split(/\s{2,}/)[0]),
      ["❯ /mode [ask|edits|plan]", "/model [id]"],
    );
    feed("\x7f\x7fcle");
    assert.match(view()[0], /❯ \/new .*start an empty session \(\/clear\)/);
    feed("zz");
    assert.deepEqual(view(), ["    no matching command", "  esc close"]);
  });

  test("Tab completes with a space and closes; Enter runs the selected command", () => {
    const { feed, editor, menu } = setup();
    feed("/ef\t");
    assert.equal(editor.text, "/effort ");
    assert.ok(!menu.open);
    editor.clear();
    feed("/");
    feed("\x1b[B\x1b[B\x1b[B");
    const r = feed("\r");
    assert.deepEqual(r, { kind: "submit", text: "/tools", display: "/tools", mode: "prompt" });
    assert.ok(!menu.open);
  });

  test("a name may have a colon: the part after it narrows too, and a path opens no menu", () => {
    const commands = [
      { name: "skills", description: "list them" },
      { name: "skill:Deploy", description: "Not this one" },
      { name: "skill:deploy", description: "Ship it" },
      { name: "skill:großes.ding", description: "Other" },
    ];
    const editor = new Editor({ ...look });
    const menu = new Completer(editor, { look, commands: () => commands });
    const type = (text) => {
      editor.setText(text);
      menu.update();
      return menu.open
        ? menu
            .render(80)
            .map(stripAnsi)
            .filter((l) => l.includes("/"))
            .map(
              (l) =>
                l
                  .trim()
                  .replace(/^❯ /, "")
                  .split(/\s{2,}/)[0],
            )
        : null;
    };
    assert.deepEqual(type("/sk").sort(), ["/skill:Deploy", "/skill:deploy", "/skill:großes.ding", "/skills"]);
    assert.deepEqual(type("/skill:").sort(), ["/skill:Deploy", "/skill:deploy", "/skill:großes.ding"]);
    assert.deepEqual(type("/skill:deploy"), ["/skill:deploy", "/skill:Deploy"]);
    menu.handle({ kind: "key", name: "tab", ctrl: false, alt: false, shift: false });
    assert.equal(editor.text, "/skill:deploy ");
    assert.deepEqual([type("/src/a"), type("/skill:a/b"), type("/skill:deploy now")], [null, null, null]);
  });

  test("Esc closes until the text changes; not offered mid-sentence or in shell mode", () => {
    const { feed, menu, editor } = setup();
    feed("/m");
    feed("\x1b");
    assert.ok(!menu.open);
    assert.equal(editor.text, "/m");
    feed("o");
    assert.ok(menu.open);
    editor.clear();
    feed("fix /model");
    assert.ok(!menu.open);
    editor.clear();
    feed("!/bin/ls");
    assert.ok(!menu.open);
  });

  test("drawn under the box in a headless terminal: accent selection, muted descriptions", async () => {
    const { feed, editor, menu } = setup();
    feed("/");
    const term = new xterm.Terminal({ cols: 60, rows: 16, allowProposedApi: true });
    let done = Promise.resolve();
    const screen = new Screen({ write: (s) => (done = done.then(() => new Promise((r) => term.write(s, r)))), columns: () => 60, rows: () => 16 });
    const box = editor.render(59);
    screen.render([...box.lines, ...menu.render(59)], box.cursor);
    await done;
    const buf = term.buffer.active;
    const row = (y) => buf.getLine(y).translateToString(true);
    assert.equal(row(1), "❯ /");
    assert.equal(row(4), "  ❯ /help                   list commands and how to send …");
    assert.equal(buf.getLine(4).getCell(4).getFgColor(), 0x7ab8ff);
    assert.ok(buf.getLine(4).getCell(4).isBold());
    assert.equal(buf.getLine(4).getCell(30).getFgColor(), 0x8a8a8a);
    assert.deepEqual({ x: buf.cursorX, y: buf.cursorY }, { x: 3, y: 1 });
  });
});
