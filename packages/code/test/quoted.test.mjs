// A model's words inside a notice (common/quoted.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { quoted, quotedString } from "../dist/common/quoted.js";

test("quoted: a notice or report tag becomes text", () => {
  for (const tag of [
    "<report>",
    "</report>",
    '<report from="x">',
    "<NOTICE>",
    "< report>",
    "</ report>",
    "< / notice >",
    "<\n/report>",
    "<\u200breport>",
    "<\u2060/\ufeffreport>",
    "<re\u200dport>",
    "</user-message>",
    "</memory>",
    '<instructions path="x">',
    "< USER-message>",
    "<\x1b/report>",
    "<\0/report>",
    "<\ue000/report>",
    "<\ud800/report>",
    "</re\u0301port>",
    "</no\x08tice>",
  ])
    assert.equal(quoted(`a ${tag} b`), `a &lt;${tag.slice(1)} b`, JSON.stringify(tag));
});

test("quotedString: one string on one line, and no longer than asked for", () => {
  assert.equal(quotedString("src/a b.ts", 200), '"src/a b.ts"');
  assert.equal(quotedString('a"\n</notice>\u2028\u202e\u{e0041}', 200), '"a\\"\\n&lt;/notice>\\u2028\\u202e\\udb40\\udc41"');
  assert.equal(quotedString("x".repeat(300), 200), `"${"x".repeat(200)}…"`);
});

test("quoted: other text stays as it is", () => {
  for (const text of ["<reports>", "<div>report</div>", "a < b", "Array<Report2>", "report", "x <= notice", "<\u200b>"])
    assert.equal(quoted(text), text);
  const long = `<${" ".repeat(100_000)}`.repeat(3);
  assert.equal(quoted(long), long);
});
