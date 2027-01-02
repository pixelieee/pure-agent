// The glob and grep tools (tools/search.ts) in a folder that keeps them busy.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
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
/** `read`: done for each file before its text is there. */
const search = (texts, pattern, signal = new AbortController().signal, read = async () => {}) => {
  const list = async () => Object.keys(texts).map((name) => ({ name, dir: false, symlink: false }));
  const readFile = async (file) => {
    const name = file.replace(/^.*[\\/]/, "");
    await read(name);
    return texts[name];
  };
  return grep.run(
    { pattern },
    { exec: { cwd: "/work", platform: "linux", list, readFile, resolve: async () => "/work", exists: async () => true }, signal },
  );
};
// With the two, every way to split the letters is tried: twice as many with each letter.
const ENDLESS = "(a+)+$";
const HARD = `${"a".repeat(60)}b`;

test("a file in which the pattern takes too long is left, and the others are searched", async () => {
  const found = await search({ "a.txt": "aa", "hard.txt": `aaa\n${HARD}\naaaa`, "long.txt": "a".repeat(400), "z.txt": "aaaaa" }, ENDLESS);
  assert.equal(
    found,
    `a.txt:1: aa\nlong.txt:1: ${"a".repeat(300)}…\nz.txt:1: aaaaa\n[1 line cut at 300 characters; 1 file not searched, the pattern took over 1 s there: hard.txt]`,
  );
});

test("a pattern that takes too long in every file ends the search", async () => {
  const texts = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`${i}.txt`, HARD]));
  assert.equal(
    await search(texts, ENDLESS),
    "No matches.\n[3 files not searched, the pattern took over 1 s there: 0.txt, 1.txt, 2.txt; stopped after 3 such files]",
  );
});

test("a stop that comes while a batch is searched ends the search at once", async () => {
  const texts = Object.fromEntries(Array.from({ length: 300 }, (_, i) => [`${String(i).padStart(3, "0")}.txt`, i === 20 ? HARD : "aa"]));
  const stop = new AbortController();
  // The last file of the first batch is really read: what follows on that runs before any timer.
  const read = async (name) => {
    if (name !== "049.txt") return;
    await readFile(new URL(import.meta.url));
    setTimeout(() => stop.abort(), 0);
  };
  // The stop is heard before the slow file has a second of its own, so that one is not named.
  assert.equal(await search(texts, ENDLESS, stop.signal, read), "No matches.\n[interrupted, so the results are partial]");
});

test("a read that fails after the stop is of no interest", async () => {
  const stop = new AbortController();
  const read = () => {
    stop.abort();
    throw new Error("gone");
  };
  assert.equal(await search({ "a.txt": "aa" }, "a", stop.signal, read), "No matches.\n[interrupted, so the results are partial]");
  await nextTurn(); // a rejection that nobody handles would end the test here
});

test("files that take a while, but none of them too long, are all searched, and none is named", async () => {
  // Each letter more takes twice as long: as many as take 30 to 60 ms here, so that the files take longer together than a batch may.
  let letters = 16;
  const takes = () => {
    const from = performance.now();
    new RegExp(ENDLESS).test(`${"a".repeat(letters)}b`);
    return performance.now() - from;
  };
  while (takes() < 30) letters++;
  const texts = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`${String(i).padStart(2, "0")}.txt`, `aa\n${"a".repeat(letters)}b\naaa`]));
  let turns = 0;
  const others = setInterval(() => turns++, 0);
  const found = await search(texts, ENDLESS);
  clearInterval(others);
  assert.ok(turns >= 10, `the program went on ${turns} times`);
  assert.equal(
    found,
    Object.keys(texts)
      .map((name) => `${name}:1: aa\n${name}:3: aaa`)
      .join("\n"),
  );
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
