// Text made safe for the terminal (common/terminal-text.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { oneLine, safe } from "../dist/common/terminal-text.js";

test("oneLine: line breaks become spaces, other control characters are written out as in safe()", () => {
  assert.equal(oneLine('unknown setting "a\n  b\r\nc", ignored\n'), 'unknown setting "a b c", ignored');
  assert.equal(oneLine("a\x1b[2Jb"), safe("a\x1b[2Jb"));
  const long = `a${" ".repeat(1_000_000)}b`; // a pattern that looks for the end of each run of spaces takes minutes
  assert.equal(oneLine(long), long);
});
