import assert from "node:assert/strict";
import { describe, test } from "node:test";
import xterm from "@xterm/headless";
import { box, detectSyncOutput, fit, glyphs, Screen, spread, stringWidth, stripAnsi, wrap } from "../packages/tui/dist/index.js";

/** A Screen writing into a headless xterm: `frames` holds every write, `view()` the visible rows. */
function fakeTty(cols, rows, sync = true) {
  const term = new xterm.Terminal({ cols, rows, scrollback: 1000, allowProposedApi: true });
  const frames = [];
  let done = Promise.resolve();
  const screen = new Screen({
    write: (s) => {
      frames.push(s);
      done = done.then(() => new Promise((r) => term.write(s, r)));
    },
    columns: () => term.cols,
    rows: () => term.rows,
    sync,
  });
  const buffer = () => term.buffer.active;
  const row = (y) => buffer().getLine(y)?.translateToString(true) ?? "";
  return {
    term,
    screen,
    frames,
    settle: () => done,
    view: () => Array.from({ length: term.rows }, (_, y) => row(buffer().baseY + y)),
    all: () => Array.from({ length: buffer().length }, (_, y) => row(y)),
    cursor: () => ({ x: buffer().cursorX, y: buffer().cursorY }),
    /** The last column of the visible rows stays empty: writing there leaves conhost in a pending wrap. */
    lastColumnEmpty: () =>
      Array.from({ length: term.rows }, (_, y) => buffer().getLine(buffer().baseY + y).getCell(term.cols - 1).getChars() === "").every(Boolean),
  };
}
const trimEnd = (rows) => {
  const out = [...rows];
  while (out.length && out.at(-1) === "") out.pop();
  return out;
};

describe("tui screen", () => {
  for (const cols of [40, 80, 120])
    test(`first frame, then only changed rows are written (${cols} cols)`, async () => {
      const t = fakeTty(cols, 10);
      t.screen.render(["one", "two", "three"], { row: 2, col: 5 });
      await t.settle();
      assert.deepEqual(trimEnd(t.view()), ["one", "two", "three"]);
      assert.deepEqual(t.cursor(), { x: 5, y: 2 });
      t.screen.render(["one", "TWO", "three"], { row: 2, col: 5 });
      await t.settle();
      const frame = t.frames.at(-1);
      assert.equal(frame, "\x1b[?2026h\x1b[?7l\x1b[?25l\x1b[1A\rTWO\x1b[K\x1b[1B\r\x1b[5C\x1b[?25h\x1b[?7h\x1b[?2026l");
      assert.deepEqual(trimEnd(t.view()), ["one", "TWO", "three"]);
      assert.deepEqual(t.cursor(), { x: 5, y: 2 });
      const n = t.frames.length;
      t.screen.render(["one", "TWO", "three"], { row: 2, col: 5 });
      assert.equal(t.frames.length, n, "an unchanged frame writes nothing");
      t.screen.render(["one", "TWO", "three"], { row: 0, col: 1 });
      assert.equal(t.frames.at(-1), "\x1b[?2026h\x1b[?7l\x1b[?25l\x1b[2A\r\x1b[1C\x1b[?25h\x1b[?7h\x1b[?2026l", "a cursor move writes only the move");
    });

  test("growing and shrinking the live region", async () => {
    const t = fakeTty(30, 10);
    t.screen.render(["a", "b"]);
    t.screen.render(["a", "b", "c", "d"]);
    await t.settle();
    assert.deepEqual(trimEnd(t.view()), ["a", "b", "c", "d"]);
    t.screen.render(["a"]);
    await t.settle();
    assert.deepEqual(trimEnd(t.view()), ["a"]);
    t.screen.render([]);
    t.screen.render(["x", "y"]);
    await t.settle();
    assert.deepEqual(trimEnd(t.view()), ["x", "y"]);
  });

  test("no row reaches the last column; wide characters are never split", async () => {
    for (const cols of [10, 40, 80]) {
      const t = fakeTty(cols, 8);
      t.screen.render(["x".repeat(200), "中".repeat(100), "a" + "中".repeat(100), "\x1b[31m" + "e\u0301".repeat(100) + "\x1b[39m"]);
      await t.settle();
      assert.ok(t.lastColumnEmpty(), `${cols} cols`);
      for (const r of t.view()) assert.ok(stringWidth(r) <= cols - 1, r);
      assert.ok(!t.view()[1].includes("\ufffd"));
    }
  });

  test("a row the terminal counts wider than we do is clipped, not wrapped", async () => {
    // xterm.js gives a soft hyphen one cell, we give it none (as conhost gives 👍🏽 four cells, we two).
    const t = fakeTty(20, 6);
    const wide = "x".repeat(19) + "\u00ad\u00ad";
    t.screen.render(["top", wide, "bottom"], { row: 2, col: 3 });
    t.screen.render(["TOP", wide, "BOTTOM"], { row: 2, col: 3 });
    await t.settle();
    assert.deepEqual(trimEnd(t.view()).map((r) => r.replace(/\u00ad/g, "")), ["TOP", "x".repeat(19), "BOTTOM"]);
    assert.deepEqual(t.cursor(), { x: 3, y: 2 });
  });

  test("committed rows are written once and never repainted", async () => {
    const t = fakeTty(40, 8);
    t.screen.render(["live 0"], { row: 0, col: 6 });
    t.screen.commit(["first answer", "\x1b[1msecond\x1b[22m answer"]);
    const before = t.frames.length;
    for (let i = 1; i <= 20; i++) t.screen.render([`live ${i}`, "status"], { row: 0, col: 6 });
    await t.settle();
    for (const f of t.frames.slice(before)) assert.ok(!f.includes("answer"), "frames after a commit never touch it");
    assert.deepEqual(trimEnd(t.view()), ["first answer", "second answer", "live 20", "status"]);
    assert.deepEqual(t.cursor(), { x: 6, y: 2 });
  });

  test("a commit and the live region below it go out in one write", () => {
    const t = fakeTty(40, 8);
    t.screen.render(["live"]);
    const n = t.frames.length;
    t.screen.commit(["done"]);
    assert.equal(t.frames.length, n + 1);
    assert.match(t.frames.at(-1), /done\x1b\[K\r\n\x1b\[J[^]*live/);
  });

  test("long committed rows wrap at cols - 1 and keep their style", async () => {
    const t = fakeTty(10, 6);
    t.screen.commit(["\x1b[31m" + "abcdefghijklmnop" + "\x1b[39m", "中文中文中文"]);
    await t.settle();
    assert.deepEqual(trimEnd(t.view()), ["abcdefghi", "jklmnop", "中文中文", "中文"]);
    const cell = t.term.buffer.active.getLine(1).getCell(0);
    assert.equal(cell.getFgColor(), 1, "the second row is still red");
    assert.ok(t.lastColumnEmpty());
  });

  test("commits scroll into scrollback in order", async () => {
    const t = fakeTty(30, 5);
    t.screen.render(["> input"]);
    for (let i = 0; i < 12; i++) t.screen.commit([`line ${i}`]);
    await t.settle();
    const all = trimEnd(t.all());
    assert.deepEqual(all, [...Array.from({ length: 12 }, (_, i) => `line ${i}`), "> input"]);
  });

  test("a live region taller than the screen shows its bottom rows", async () => {
    const t = fakeTty(30, 4);
    t.screen.render(Array.from({ length: 10 }, (_, i) => `row ${i}`), { row: 9, col: 0 });
    await t.settle();
    assert.deepEqual(t.view(), ["row 6", "row 7", "row 8", "row 9"]);
    assert.deepEqual(trimEnd(t.all()), ["row 6", "row 7", "row 8", "row 9"], "nothing pushed into scrollback");
  });

  for (const [from, to] of [[80, 40], [40, 120], [120, 30]])
    test(`resize ${from} -> ${to} leaves no ghost rows and keeps the cursor`, async () => {
      const t = fakeTty(from, 12);
      const g = glyphs("unicode");
      const frame = (w) => [...box(["hello 中文 world", "second"], w - 1, g, { title: "Box" }), "status"];
      t.screen.commit(["committed one", "committed two"]);
      t.screen.render(frame(from), { row: 2, col: 4 });
      await t.settle();
      t.term.resize(to, 12);
      t.screen.render(frame(to), { row: 2, col: 4 });
      await t.settle();
      const view = trimEnd(t.view());
      assert.deepEqual(view.slice(0, 2), ["committed one", "committed two"]);
      assert.equal(view.length, 2 + 5, view.join("\n"));
      assert.equal(view.filter((r) => r.includes("Box")).length, 1, "one box, no leftover border");
      assert.ok(view.slice(2, 6).every((r) => stringWidth(r) === to - 1), "box drawn at the new width");
      assert.deepEqual(t.cursor(), { x: 4, y: 4 });
      assert.ok(t.lastColumnEmpty());
    });

  test("redraw repaints the recent transcript and the live region", async () => {
    const t = fakeTty(30, 6);
    t.screen.commit(["kept"]);
    t.screen.render(["live"], { row: 0, col: 2 });
    await t.settle();
    t.term.write("garbage from another process\r\n");
    t.screen.redraw();
    await t.settle();
    assert.deepEqual(trimEnd(t.view()), ["kept", "live"]);
    assert.deepEqual(t.cursor(), { x: 2, y: 1 });
  });

  test("stop leaves the live region and a fresh row below it", async () => {
    const t = fakeTty(30, 6);
    t.screen.render(["a", "b", "c"], { row: 0, col: 0 });
    t.screen.stop();
    await t.settle();
    assert.deepEqual(trimEnd(t.view()), ["a", "b", "c"]);
    assert.deepEqual(t.cursor(), { x: 0, y: 3 });
    assert.ok(t.frames.at(-1).includes("\x1b[?25h"));
  });

  test("synchronized output only when asked", () => {
    const on = fakeTty(20, 4, true);
    const off = fakeTty(20, 4, false);
    on.screen.render(["x"]);
    off.screen.render(["x"]);
    assert.ok(on.frames[0].startsWith("\x1b[?2026h") && on.frames[0].endsWith("\x1b[?2026l"));
    assert.ok(!off.frames[0].includes("2026"));
    assert.equal(detectSyncOutput({}, "win32"), false, "conhost");
    assert.equal(detectSyncOutput({ WT_SESSION: "1" }, "win32"), true);
    assert.equal(detectSyncOutput({ TERM: "linux" }, "linux"), false);
    assert.equal(detectSyncOutput({ TERM: "xterm-256color" }, "darwin"), true);
  });
});

describe("tui layout", () => {
  const g = glyphs("unicode");
  test("fit pads or cuts to an exact width", () => {
    assert.equal(fit("ab", 4), "ab  ");
    assert.equal(fit("中文字", 5), "中文…");
    assert.equal(stringWidth(fit("中文字", 4)), 4);
  });

  test("wrap never splits a cluster and carries styles", () => {
    assert.deepEqual(wrap("abcdef", 4), ["abcd", "ef"]);
    assert.deepEqual(wrap("中文中", 3), ["中", "文", "中"]);
    assert.deepEqual(wrap("👨‍👩‍👧x", 2), ["👨‍👩‍👧", "x"]);
    assert.deepEqual(wrap("\x1b[31mabcd\x1b[0mef", 3), ["\x1b[31mabc\x1b[0m", "\x1b[31md\x1b[0mef"]);
    assert.deepEqual(wrap("", 5), [""]);
  });

  test("spread drops the right side before cutting the left", () => {
    assert.equal(spread("left", "right", 12), "left   right");
    assert.equal(spread("left", "right", 9), "left");
    assert.equal(spread("a long left side", "r", 8), "a long …");
  });

  test("box is exactly as wide as asked, with CJK content", () => {
    for (const w of [8, 20, 79]) {
      const rows = box(["中文 text", "x".repeat(100)], w, g, { title: "Title" });
      assert.equal(rows.length, 4);
      for (const r of rows) assert.equal(stringWidth(r), w, `${w}: ${r}`);
    }
    assert.ok(box([], 20, g, { title: "Run this command?" })[0].startsWith("╭─ Run this"));
    assert.deepEqual(box(["hi"], 6, glyphs("ascii")).map(stripAnsi), ["+----+", "| hi |", "+----+"]);
  });
});
