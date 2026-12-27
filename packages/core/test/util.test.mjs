// The helpers of the built-in tools (tools/util.ts): globs.
import assert from "node:assert/strict";
import { test } from "node:test";
import { matchesGlob } from "@pure-agent/core";

const matching = (glob, names) => names.filter((name) => matchesGlob(name, glob));

test("a comma in a glob: alternatives in braces, else part of a name or between whole patterns", () => {
  const names = ["a,b.txt", "a.png", "ab.txt", "b.txt", "src/a,b.txt"];
  assert.deepEqual(matching("a,b.txt", names), ["a,b.txt", "b.txt", "src/a,b.txt"]);
  assert.deepEqual(matching("a.*,ab.*", names), ["a.png", "ab.txt"]);
  assert.deepEqual(matching("*.{txt,png}", names), names);
  assert.deepEqual(matching("{a,{b,c}}.{png,txt}", names), ["a.png", "b.txt"]);
  assert.deepEqual(matching("{a,x},b.txt", names), ["a,b.txt", "b.txt", "src/a,b.txt"]);
});

test("a list of globs: each without a / matches at any depth, and spaces around it do not count", () => {
  const names = ["src/x.ts", "src/deep/x.ts", "src/deep/y.js", "y.js", "src/ y.js"];
  assert.deepEqual(matching("src/*.ts,*.js", names), ["src/x.ts", "src/deep/y.js", "y.js", "src/ y.js"]);
  assert.deepEqual(matching("src/*.ts, y.js", names), ["src/x.ts", "src/deep/y.js", "y.js"]);
  assert.deepEqual(matching(" y.js", names), ["src/ y.js"], "one glob is taken as it is");
});

test("a brace without its partner is a brace", () => {
  const names = ["{a.txt", "a}.txt", "a.txt", "{b,c", "b"];
  assert.deepEqual(matching("{a.txt", names), ["{a.txt"]);
  assert.deepEqual(matching("a}.txt", names), ["a}.txt"]);
  assert.deepEqual(matching("{b,c", names), ["{b,c"]);
  assert.deepEqual(matching("{{a,b}.txt", names), ["{a.txt"]);
});
