// The splitter for bash commands (shell-parts.ts): which words each command of a chain gets, and what it gives up on.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { shellParts } from "../dist/shell-parts.js";

const words = (command) => shellParts(command)?.map((p) => p.words.map((w) => w.text));

describe("shell parts", () => {
  test("operators and newlines split, quotes do not; the words come without their quotes", () => {
    assert.deepEqual(words("a b && c || d; e | f\ng"), [["a", "b"], ["c"], ["d"], ["e"], ["f"], ["g"]]);
    assert.deepEqual(words("a&&b|c;"), [["a"], ["b"], ["c"]]);
    assert.deepEqual(words(`a "b && c" 'd | "e"\n;' f"g"'h'`), [["a", "b && c", 'd | "e"\n;', "fgh"]]);
    assert.deepEqual(words(String.raw`a "b\"c\\d\|e" ''`), [["a", 'b"c\\d\\|e', ""]]);
    assert.deepEqual(words("a &&\n\n  b\n\nc\n"), [["a"], ["b"], ["c"]]);
  });

  test("the text of a part is its words as written; what reads a pipe says so, also over a line break", () => {
    assert.deepEqual(
      shellParts("a  'b  c'\t2>/dev/null |\n d && e").map((p) => [p.text, p.piped]),
      [
        ["a 'b  c'", false],
        ["d", true],
        ["e", false],
      ],
    );
  });

  test("output thrown away is no word", () => {
    for (const end of [">/dev/null", "> /dev/null", "2>/dev/null", "1>/dev/null 2>&1", "&>/dev/null", "2>&1"])
      assert.deepEqual(words(`a b ${end}; c`), [["a", "b"], ["c"]], end);
  });

  test("a glob is marked, unless it is quoted", () => {
    assert.deepEqual(
      shellParts("a *.js '*.js' b[1] \"?\"")[0].words.map((w) => w.glob),
      [false, true, false, true, false],
    );
  });

  test("it gives up on what it does not know for certain", () => {
    const unknown = [
      "",
      "  ",
      "a &",
      "a & b",
      "a |& b",
      "a &&",
      "a |",
      "&& a",
      "a ;; b",
      "a; ; b",
      "a && && b",
      "a && ; b",
      "a > b",
      "a >> b",
      "a < b",
      "a << E\nb\nE",
      "a <<< b",
      "a 3>/dev/null",
      "a>/dev/null",
      "a >/dev/null/../b",
      "a >/dev/nullx",
      'a >/dev/null"x"',
      "a 2>&1x",
      "a 2>&12",
      "a 2>&-",
      "a >&b",
      "a &>b",
      "a >/dev/null &",
      "a $(b)",
      "a `b`",
      'a "$(b)"',
      'a "`b`"',
      "a $B",
      'a "$B"',
      "a $'b'",
      'a $"b"',
      "(a)",
      "a <(b)",
      "{ a; }",
      "a {b,c}",
      "a() { b; }",
      "a 'b",
      'a "b',
      `a "b'`,
      "a \\; b",
      "a b\\ c",
      "a \\\nb",
      'a "b\\\nc"',
      "a # b",
      "#a\nb",
      "a\r\nb",
      "a \u0000",
      "a \u001b[2K",
      "a\u00a0b",
      "a\u2028b",
      "a \u00e0b", // its second byte in UTF-8 is A0
    ];
    for (const command of unknown) assert.equal(shellParts(command), undefined, JSON.stringify(command));
  });
});
