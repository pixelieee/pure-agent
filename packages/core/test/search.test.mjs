// The glob and grep tools (tools/search.ts) in a folder that keeps them busy.
import assert from "node:assert/strict";
import { test } from "node:test";
import { glob, grep, ToolError } from "@pure-agent/core";

test("an interrupt ends glob and grep between the files of one folder", async () => {
  // Every file takes a while to match, and none does: without a pause, the interrupt would come after all of them.
  const list = async () => Array.from({ length: 5_000 }, (_, i) => ({ name: `${"a".repeat(200)}${i}`, dir: false, symlink: false }));
  const exec = { cwd: "/work", platform: "linux", list, resolve: async () => "/work", exists: async () => true };
  const pattern = `{${"*b,".repeat(600)}}`;
  for (const run of [(ctx) => glob.run({ pattern }, ctx), (ctx) => grep.run({ pattern: "x", glob: pattern }, ctx)]) {
    const stop = new AbortController();
    setImmediate(() => stop.abort());
    assert.match(await run({ exec, signal: stop.signal }), /interrupted, so the results are partial/);
  }
});

/** grep over files that are made up: their names and texts. */
const search = (texts, pattern, signal = new AbortController().signal) => {
  const list = async () => Object.keys(texts).map((name) => ({ name, dir: false, symlink: false }));
  const readFile = async (file) => texts[file.replace(/^.*[\\/]/, "")];
  return grep.run(
    { pattern },
    { exec: { cwd: "/work", platform: "linux", list, readFile, resolve: async () => "/work", exists: async () => true }, signal },
  );
};
// With the two, every way to split the letters is tried: twice as many with each letter.
const ENDLESS = "(a+)+$";
const HARD = `${"a".repeat(60)}b`;

test("a file in which the pattern takes too long is left, and the others are searched", async () => {
  const found = await search({ "a.txt": "aa", "hard.txt": `aaa\n${HARD}\naaaa`, "z.txt": "aaaaa" }, ENDLESS);
  assert.equal(found, "a.txt:1: aa\nhard.txt:1: aaa\nz.txt:1: aaaaa\n[1 file not searched to the end, the pattern took over 1 s there: hard.txt]");
});

test("a pattern that takes too long in every file ends the search, and a stop is heard meanwhile", async () => {
  const texts = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`${i}.txt`, HARD]));
  assert.equal(
    await search(texts, ENDLESS),
    "No matches.\n[3 files not searched to the end, the pattern took over 1 s there: 0.txt, 1.txt, 2.txt; stopped after 3 such files]",
  );
  const stop = new AbortController();
  setImmediate(() => stop.abort());
  assert.match(await search(texts, ENDLESS, stop.signal), /1 file not searched to the end.*interrupted/s);
});

test("every line is found in its order, across many files and large ones", async () => {
  const texts = Object.fromEntries(Array.from({ length: 130 }, (_, i) => [`${i}.txt`, `${i % 60 ? "" : "x".repeat(900_000)}\nword ${i}`]));
  assert.deepEqual(
    (await search(texts, "^word")).split("\n"),
    Object.keys(texts)
      .sort()
      .map((name) => `${name}:2: word ${name.slice(0, -4)}`),
  );
});

test("a glob that is too long is an error that says so", async () => {
  const pattern = `{${"a,".repeat(200_000)}}`;
  await assert.rejects(
    async () => glob.run({ pattern }, { exec: { platform: "linux" } }),
    (err) =>
      err instanceof ToolError && err.message === "The glob has 400,002 characters, and at most 2,000 are taken. Use a wider one, or several calls.",
  );
});
