// What the rules of a .gitignore leave out (ignore-rules.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { gitignore } from "../dist/index.js";

/** The paths that the rules leave out; one that ends in a slash is a directory. */
const out = (rules, paths) => {
  const ignored = gitignore(rules);
  return paths.filter((p) => ignored(p.replace(/\/$/, ""), p.endsWith("/")));
};

test("globs, anchors, directories, negation and **", () => {
  const rules = "node_modules/\r\ndist/\n*.log\n/secret.txt\n!keep.log\ndocs/**/draft.md\n# comment\nbuild\n";
  assert.deepEqual(out(rules, ["dist/", "dist", "a/dist/"]), ["dist/", "a/dist/"]);
  assert.deepEqual(out(rules, ["a/b/app.log", "keep.log", "app.logs"]), ["a/b/app.log"]);
  assert.deepEqual(out(rules, ["secret.txt", "sub/secret.txt"]), ["secret.txt"]);
  assert.deepEqual(out(rules, ["docs/a/b/draft.md", "docs/draft.md", "draft.md", "docs/xdraft.md"]), ["docs/a/b/draft.md", "docs/draft.md"]);
  assert.deepEqual(out(rules, ["x/build/", "build", "# comment"]), ["x/build/", "build"]);
  assert.deepEqual(out("a?c\ntmp/**\nx**z/y\n", ["abc", "a/c", "tmp", "tmp/a/b", "x/a/z/y"]), ["abc", "tmp/a/b", "x/a/z/y"]);
});

// Tried one way after the other, these stars could be placed in more ways than can be counted, and the test would not end.
test("a rule with many stars takes no longer than another", () => {
  const name = "a".repeat(200);
  assert.deepEqual(out(`${"*a".repeat(20)}b\n`, [name, `${name}b`]), [`${name}b`]);
  assert.deepEqual(out(`${"**/".repeat(20)}b\n`, [`${"a/".repeat(60)}c`]), []);
});

test("an emoji, or another character of two UTF-16 units, is one character", () => {
  assert.deepEqual(out("🙂.txt\nd🙂/\n𠮷.txt\n", ["🙂.txt", "a/𠮷.txt", "d🙂/", "🙃.txt"]), ["🙂.txt", "a/𠮷.txt", "d🙂/"]);
  assert.deepEqual(out("a?\n", ["a🙂", "a", "ab"]), ["a🙂", "ab"]);
});

test("a rule over 1,000 characters is left out, and so are the rules after 20,000 in all", () => {
  const long = "x".repeat(1_000);
  assert.deepEqual(out(`${long}\n${long}y\nafter\n`, [long, `${long}y`, "after"]), [long, "after"]);
  const comments = `#${"#".repeat(30_000)}\n`;
  const rules = `first\n${comments}${`${long}\n`.repeat(19)}second\n${long}\nthird\n`;
  assert.deepEqual(out(rules, ["first", "second", "third"]), ["first", "second"]);
});
