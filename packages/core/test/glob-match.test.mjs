// Matching paths against globs (tools/glob-match.ts).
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

test("stars, folders and letters", () => {
  const names = ["a.ts", "src/a.ts", "src/deep/b.ts", "src/deep/b.tsx", "src/.ts"];
  assert.deepEqual(matching("src/*.ts", names), ["src/a.ts", "src/.ts"]);
  assert.deepEqual(matching("src/**/*.ts", names), ["src/a.ts", "src/deep/b.ts", "src/.ts"]);
  assert.deepEqual(matching("**/a.ts", names), ["a.ts", "src/a.ts"]);
  assert.deepEqual(matching("src/**", names), names.slice(1));
  assert.deepEqual(matching("{src/**/,}?.ts", names), ["a.ts", "src/a.ts", "src/deep/b.ts"]);
  assert.deepEqual(matching("**/{b*,x}", names), ["src/deep/b.ts", "src/deep/b.tsx"]);
  assert.deepEqual(matching("?.txt", ["é.txt", "🙂.txt", "ab.txt"]), ["é.txt", "🙂.txt"]);
  assert.deepEqual([matchesGlob("SRC/Straße.TS", "src/straße.ts", true), matchesGlob("SRC/a.ts", "src/a.ts")], [true, false]);
});

// Tried one way after the other, these stars could be placed in more ways than can be counted, and the test would not end.
test("a glob with many stars takes no longer than another", () => {
  const name = "a".repeat(200);
  assert.deepEqual(matching(`${"*a".repeat(20)}b`, [name, `${name}b`]), [`${name}b`]);
  assert.deepEqual(matching(`${"**/".repeat(20)}{${"*a,".repeat(20)}}/b`, [`${"a/".repeat(60)}c`]), []);
});
