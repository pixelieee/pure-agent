// Styled lines broken by a function for plain text (restyle in layout.ts).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { restyle, stripAnsi, wordWrap } from "../dist/index.js";

const at = (width) => (plain) => wordWrap(plain, width);

describe("restyle()", () => {
  test("breaks between words; a style that goes on is closed at the end of a row and opened on the next", () => {
    const line = "a \x1b[31mred word\x1b[39m and \x1b[1mbold\x1b[22m";
    assert.deepEqual(restyle(line, at(6)), ["a \x1b[31mred\x1b[0m", "\x1b[31mword\x1b[39m", "and", "\x1b[1mbold\x1b[22m"]);
  });

  test("the plain text of the rows is what the plain wrapping gives, for any width", () => {
    const line = "read   \x1b[90mread   Read a text file, 中文字符 too; \x1b[1;32mlong-word-without-breaks\x1b[0m, the end.\x1b[39m";
    for (let width = 2; width < 80; width++)
      assert.deepEqual(restyle(line, at(width)).map(stripAnsi), wordWrap(stripAnsi(line), width), String(width));
  });

  test("a line that fits stays as it is, and one without styles is only broken", () => {
    const line = "\x1b[33mfits\x1b[39m here";
    assert.deepEqual(restyle(line, at(40)), [line]);
    assert.deepEqual(restyle("one two", at(4)), ["one", "two"]);
    assert.deepEqual(restyle("", at(4)), [""]);
  });
});
