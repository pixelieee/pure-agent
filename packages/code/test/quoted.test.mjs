// A model's words inside a notice (common/quoted.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { quoted } from "../dist/common/quoted.js";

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

test("quoted: other text stays as it is", () => {
  for (const text of ["<reports>", "<div>report</div>", "a < b", "Array<Report2>", "report", "x <= notice", "<\u200b>"])
    assert.equal(quoted(text), text);
  const long = `<${" ".repeat(100_000)}`.repeat(3);
  assert.equal(quoted(long), long);
});
