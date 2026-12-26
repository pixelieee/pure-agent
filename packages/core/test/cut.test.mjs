// Text is cut between characters, never inside one.
import assert from "node:assert/strict";
import { test } from "node:test";
import { endOf, startOf } from "../dist/cut.js";
import { truncate } from "../dist/tools/util.js";

const SMILE = "\u{1F600}";
const HALF = /\p{Surrogate}/u;

test("startOf and endOf keep whole characters within the length", () => {
  assert.equal(startOf(`a${SMILE}b`, 2), "a");
  assert.equal(startOf(`a${SMILE}b`, 3), `a${SMILE}`);
  assert.equal(endOf(`a${SMILE}b`, 2), "b");
  assert.equal(endOf(`a${SMILE}b`, 3), `${SMILE}b`);
  assert.equal(startOf(SMILE, 1), "");
  assert.equal(endOf(SMILE, 1), "");
  assert.deepEqual([startOf("abc", 0), endOf("abc", 0)], ["", ""]);
  assert.deepEqual([startOf("abc", 9), endOf("abc", 9)], ["abc", "abc"]);
});

test("a long output of emoji is cut between them, and the count of what is left out is exact", () => {
  for (const lead of ["", "a"]) {
    const text = lead + SMILE.repeat(20_000);
    const out = truncate(text);
    assert.doesNotMatch(out, HALF);
    const [, start, omitted, end] = /^(.*)\n\n\.\.\. \[(\d+) characters omitted\] \.\.\.\n\n(.*)$/su.exec(out);
    assert.equal(start.length + Number(omitted) + end.length, text.length);
  }
});
