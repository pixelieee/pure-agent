import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { jsonProblem } from "../dist/common/json-problem.js";

describe("jsonProblem()", () => {
  test("a very long string with escapes", () => {
    const long = `"${"\\n\\u00e9".repeat(3_000_000)}"`;
    assert.equal(jsonProblem(`[${long} 1]`), `not valid JSON (line 1, column ${long.length + 3})`);
  });

  test("the place where a text stops being JSON, and none of the text", () => {
    for (const [text, line, column] of [
      ["", 1, 1],
      ["\ufeff{}", 1, 1],
      ["nope", 1, 1],
      ['{"a":1,}', 1, 8],
      ['{"a" 1}', 1, 6],
      ["{a:1}", 1, 2],
      ["[1,2", 1, 5],
      ["[1 2]", 1, 4],
      ["[1}", 1, 3],
      ["[,1]", 1, 2],
      ["{} x", 1, 4],
      ["[01]", 1, 3],
      ['{\r\n  "a": [true, null, -1.5e3],\r\n  "b": "\\u12"\r\n}', 3, 8],
      ['{\n  "a": {"b": []}\n  "c": 1\n}', 3, 3],
      ['{\n  // a comment\n  "a": 1\n}', 2, 3],
    ]) {
      assert.throws(() => JSON.parse(text), JSON.stringify(text));
      assert.equal(jsonProblem(text), `not valid JSON (line ${line}, column ${column})`, JSON.stringify(text));
    }
  });
});
