import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createTheme, glyphs, Pager, stripAnsi } from "../dist/index.js";

const look = { theme: createTheme("none", 0), glyphs: glyphs("unicode") };
const key = (name, mods = {}) => ({ kind: "key", name, ctrl: false, alt: false, shift: false, ...mods });

describe("pager", () => {
  test("opens at the end, scrolls, and closes on ctrl+o, esc or q", () => {
    let rows = Array.from({ length: 50 }, (_, i) => `row ${i}`);
    let version = 1;
    const p = new Pager({ look, title: "Expanded", rows: () => rows, version: () => version });
    const view = () => p.render(40, 14).map(stripAnsi);
    let v = view();
    assert.equal(v.length, 14, "fills the screen");
    assert.equal(v[0], "Expanded");
    assert.deepEqual(
      v.slice(2, 12),
      Array.from({ length: 10 }, (_, i) => `row ${40 + i}`),
      "the latest rows",
    );
    assert.match(v[13], /^esc back +41–50 of 50$/, "the key line shrinks to fit");
    assert.match(stripAnsi(p.render(60, 14).at(-1)), /^↑↓ pgup pgdn · ctrl\+o or esc back +41–50 of 50$/);
    assert.match(stripAnsi(p.render(80, 14).at(-1)), /^↑↓ scroll · pgup pgdn page · home end · ctrl\+o or esc back +41–50 of 50$/);
    p.key(key("pageup"), 14);
    assert.equal(view()[2], "row 31", "a page is the body less one row");
    p.key(key("up"), 14);
    assert.equal(view()[2], "row 30");
    p.key(key("home"), 14);
    assert.equal(view()[2], "row 0");
    p.key(key("up"), 14);
    assert.equal(view()[2], "row 0", "stops at the top");
    rows = [...rows, "row 50"];
    version++;
    assert.equal(view()[2], "row 0", "new rows do not move a reader who scrolled up");
    p.key(key("g", { shift: true }), 14);
    v = view();
    assert.equal(v[11], "row 50", "G goes to the end");
    rows = [...rows, "row 51"];
    version++;
    assert.equal(view()[11], "row 51", "at the end, it follows new rows");
    assert.equal(p.key(key("o", { ctrl: true }), 14), "close");
    assert.equal(p.key(key("escape"), 14), "close");
    assert.equal(p.key(key("q"), 14), "close");
    assert.equal(p.key(key("x"), 14), undefined);
  });

  test("short content: no position, blank rows below; long lines wrap", () => {
    const p = new Pager({ look, title: "T", rows: () => ["a", "b".repeat(25)] });
    const v = p.render(20, 8).map(stripAnsi);
    assert.deepEqual(v.slice(2, 6), ["a", "b".repeat(20), "b".repeat(5), ""]);
    assert.doesNotMatch(v[7], /of/);
  });
});
