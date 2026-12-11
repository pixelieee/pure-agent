import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import xterm from "@xterm/headless";
import { appendHistory, createTheme, Editor, glyphs, History, KeyDecoder, loadHistory, Screen, stripAnsi } from "../dist/index.js";

const theme = createTheme("dark", 3);
const g = glyphs("unicode");

/** An editor fed raw terminal bytes, as the Terminal would after decoding. */
function editor(opts = {}) {
  let now = 0;
  const ed = new Editor({ theme, glyphs: g, now: () => now, ...opts });
  const results = [];
  const feed = (bytes, platform = "linux") => {
    const d = new KeyDecoder(platform);
    for (const e of [...d.feed(bytes), ...d.flush()]) results.push(ed.handle(e));
    return results.at(-1);
  };
  const view = (width = 40) => {
    const r = ed.render(width);
    return { ...r, plain: r.lines.map(stripAnsi) };
  };
  return { ed, feed, view, results, tick: (ms) => (now += ms) };
}

/** The editor drawn by the renderer into a headless xterm. */
async function onScreen(ed, cols, rows = 12) {
  const term = new xterm.Terminal({ cols, rows, allowProposedApi: true });
  let done = Promise.resolve();
  const screen = new Screen({ write: (s) => (done = done.then(() => new Promise((r) => term.write(s, r)))), columns: () => cols, rows: () => rows });
  const { lines, cursor } = ed.render(cols - 1);
  screen.render(lines, cursor);
  await done;
  const buf = term.buffer.active;
  return {
    rows: Array.from({ length: rows }, (_, y) => buf.getLine(y).translateToString(true)),
    cursor: { x: buf.cursorX, y: buf.cursorY },
    cell: (x, y) => buf.getLine(y).getCell(x),
  };
}

describe("tui editor", () => {
  test("empty box: rules, prompt in bold accent, the placeholder on the bottom rule (nothing after the cursor, for IMEs)", async () => {
    const { ed, view } = editor({ placeholder: "ask mode: writes and commands ask first" });
    assert.deepEqual(view(30).plain, ["─".repeat(30), "❯ ", "── ask mode: writes and co… ──"]);
    const s = await onScreen(ed, 60);
    assert.equal(s.rows[1].trimEnd(), "❯");
    assert.equal(s.rows[2], "── ask mode: writes and commands ask first " + "─".repeat(16));
    assert.deepEqual(s.cursor, { x: 2, y: 1 });
    const prompt = s.cell(0, 1);
    assert.ok(prompt.isBold() && prompt.getFgColor() === 0x7ab8ff);
    assert.equal(s.cell(3, 2).getFgColor(), 0x8a8a8a);
    assert.equal(s.cell(0, 0).getFgColor(), 0x3a3a3a);
    assert.equal(s.cell(0, 2).getFgColor(), 0x3a3a3a);
  });

  test("CJK and emoji: the cursor lands after the cells they take", async () => {
    const { ed, feed } = editor();
    feed("中文 ok 👍🏽");
    let s = await onScreen(ed, 40);
    assert.equal(s.rows[1], "❯ 中文 ok 👍🏽");
    assert.deepEqual(s.cursor, { x: 2 + 4 + 1 + 2 + 1 + 2, y: 1 });
    feed("\x1b[D\x1b[D\x1b[D\x1b[D"); // left over 👍🏽, space, k, o
    s = await onScreen(ed, 40);
    assert.deepEqual(s.cursor, { x: 7, y: 1 });
    feed("\x1b[D\x1b[D");
    assert.equal(ed.cursor, 1, "one left steps over a whole wide character");
  });

  test("long lines wrap at spaces, CJK between characters, continuation indented 2", () => {
    const { feed, view } = editor();
    feed("the quick brown fox jumps over");
    assert.deepEqual(view(16).plain.slice(1, -1), ["❯ the quick ", "  brown fox ", "  jumps over"]);
    const cjk = editor();
    cjk.feed("一二三四五六七八九十");
    const rows = cjk.view(12).plain.slice(1, -1);
    assert.deepEqual(rows, ["❯ 一二三四五", "  六七八九十", "  "], "a full last row puts the cursor on a fresh one");
    assert.deepEqual(cjk.view(12).cursor, { row: 3, col: 2 });
    const marks = editor();
    marks.feed("一二三四五，六七八九。");
    assert.deepEqual(marks.view(12).plain.slice(1, -1), ["❯ 一二三四", "  五，六七八", "  九。"], "kinsoku: no row starts with ， or 。");
  });

  test("newline keys: Shift+Enter (win32-input-mode) and backslash+Enter; not Ctrl+J or Alt+Enter", () => {
    const { ed, feed } = editor();
    feed("a");
    feed("\x1b[13;28;13;1;16;1_", "win32"); // Shift+Enter as a win32-input-mode record
    feed("b\nc\x1b\rd\\\re");
    assert.equal(ed.text, "a\nbcd\ne");
    const r = feed("\r");
    assert.deepEqual(r, { kind: "submit", text: "a\nbcd\ne", display: "a\nbcd\ne", mode: "prompt" });
    assert.equal(ed.text, "");
  });

  test("readline keys: Ctrl+A/E/K/U/W/Y, Alt+B/F, Home/End", () => {
    const { ed, feed } = editor();
    feed("hello big world");
    feed("\x1bb");
    assert.equal(ed.cursor, 10);
    feed("\x1bb\x1bf");
    assert.equal(ed.cursor, 9);
    feed("\x01");
    assert.equal(ed.cursor, 0);
    feed("\x05\x17");
    assert.equal(ed.text, "hello big ");
    feed("\x01\x0b");
    assert.equal(ed.text, "");
    feed("\x19");
    assert.equal(ed.text, "hello big ", "Ctrl+Y yanks what was killed");
    feed("\x1b[H");
    assert.equal(ed.cursor, 0);
    feed("\x1b[F\x15");
    assert.equal(ed.text, "");
    feed("one\x1b[13;2utwo\x01\x15");
    assert.equal(ed.text, "onetwo", "Ctrl+U at a line start joins it with the line above");
  });

  test("Up/Down move between rows, then walk the history and keep the draft", () => {
    const history = new History(["first", "second"]);
    const { ed, feed } = editor({ history });
    feed("draft\x1b[13;2uline2");
    feed("\x1b[A");
    assert.equal(ed.cursor, 5, "up moves within the box first");
    feed("\x1b[A");
    assert.equal(ed.text, "second");
    feed("\x1b[A\x1b[A");
    assert.equal(ed.text, "first");
    feed("\x1b[B\x1b[B");
    assert.equal(ed.text, "draft\nline2");
  });

  test("large pastes become chips that delete as one and expand on submit", () => {
    const { ed, feed, view } = editor();
    const big = Array.from({ length: 120 }, (_, i) => `line ${i}`).join("\r\n");
    feed(`see \x1b[200~${big}\x1b[201~ and \x1b[200~${big.replace("0", "X")}\x1b[201~`);
    assert.equal(ed.text, "see [pasted 120 lines] and [pasted 120 lines #2]");
    feed("\x1b[D".repeat(5) + "\x7f");
    assert.equal(ed.text, "see [pasted 120 lines]and [pasted 120 lines #2]", "left steps over a chip as one unit");
    feed("\x7f");
    assert.equal(ed.text, "see and [pasted 120 lines #2]", "backspace removes a whole chip");
    assert.match(view(60).lines[1], /\x1b\[38;2;122;184;255m\[pasted 120 lines #2\]/);
    const r = feed("\r");
    assert.equal(r.text, `see and ${big.replace("0", "X").replace(/\r\n/g, "\n")}`);
    assert.equal(r.display, "see and [pasted 120 lines #2]");
    feed(`\x1b[200~a\tb\x1b[31m\x1b[201~`);
    assert.equal(ed.text, "a    b", "small pastes go in as text, without tabs or escapes");
  });

  test("! on an empty box switches to shell mode with warning rules; backspace leaves it", async () => {
    const { ed, feed, view } = editor();
    feed("!");
    assert.equal(ed.mode, "shell");
    assert.equal(ed.text, "");
    feed("ls -la");
    const s = await onScreen(ed, 40);
    assert.equal(s.rows[1], "! ls -la");
    assert.equal(s.cell(0, 0).getFgColor(), 0xe5c07b);
    assert.equal(s.cell(0, 1).getFgColor(), 0xe5c07b);
    assert.deepEqual(feed("\r"), { kind: "submit", text: "ls -la", display: "ls -la", mode: "shell" });
    feed("\x1b[A");
    assert.equal(ed.mode, "shell", "history brings shell mode back");
    feed("\x15\x7f");
    assert.equal(ed.mode, "prompt");
    assert.match(view().plain[1], /^❯ /);
  });

  test("Esc twice clears a non-empty box and keeps it in history; one Esc is left to the caller", () => {
    const { ed, feed, tick } = editor();
    feed("abc");
    const key = { kind: "key", name: "escape", ctrl: false, alt: false, shift: false };
    assert.equal(ed.handle(key), null);
    assert.ok(ed.escArmed);
    tick(900);
    assert.ok(!ed.escArmed, "the second Esc must come soon");
    assert.equal(ed.handle(key), null);
    tick(100);
    assert.deepEqual(ed.handle(key), { kind: "handled" });
    assert.equal(ed.text, "");
    assert.equal(ed.history.prev(""), "abc");
  });

  test("a tall box scrolls with the cursor and says which rows it shows", () => {
    const { ed, feed, view } = editor({ maxRows: 3 });
    feed("1\x1b[13;2u2\x1b[13;2u3\x1b[13;2u4\x1b[13;2u5");
    let v = view(30);
    assert.deepEqual(v.plain.slice(1, -1), ["  3", "  4", "  5"]);
    assert.match(v.plain.at(-1), /─ 3–5 of 5 rows ──$/);
    assert.equal(stripAnsi(v.lines.at(-1)).length, 30);
    feed("\x1b[A\x1b[A\x1b[A");
    v = view(30);
    assert.deepEqual(v.plain.slice(1, -1), ["  2", "  3", "  4"]);
    assert.deepEqual(v.cursor, { row: 1, col: 3 });
    assert.equal(ed.cursor, 3);
  });

  test("history file round trip skips bad lines", () => {
    const dir = mkdtempSync(join(tmpdir(), "pure-hist-"));
    try {
      const file = join(dir, "sub", "history.jsonl");
      appendHistory(file, "one");
      appendHistory(file, "two\nlines");
      assert.deepEqual(loadHistory(file), ["one", "two\nlines"]);
      assert.deepEqual(loadHistory(join(dir, "missing")), []);
      const h = new History(["a", "a2"], 2);
      h.push("b");
      assert.equal(h.size, 2);
      assert.equal(h.prev(""), "b");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("while a task runs the rules dim and the prompt is the spinner colour, not bold; idle restores both", () => {
    const ed = new Editor({ theme: createTheme("dark", 3), glyphs: glyphs("unicode") });
    const idle = ed.render(40).lines;
    ed.busy = true;
    const busy = ed.render(40).lines;
    assert.match(busy[0], /^\x1b\[2m\x1b\[38;2;/, "rule dimmed");
    assert.doesNotMatch(idle[0], /\x1b\[2m/);
    assert.match(busy[1], /^\x1b\[38;2;122;184;255m❯/, "accent, no bold");
    assert.match(idle[1], /^\x1b\[1m\x1b\[38;2;122;184;255m❯/);
    ed.busy = false;
    assert.deepEqual(ed.render(40).lines, idle);
  });
});
