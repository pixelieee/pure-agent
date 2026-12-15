// The built-in tools say what they skip or cut: a result never leaves something out without a word, and each
// description states its limits.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { LocalExecutor, glob, grep, ls, read, shell } from "@pure-agent/core";

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-limits-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const exec = new LocalExecutor(dir);
const ctx = { exec, signal: new AbortController().signal, agent: "test", emit() {}, attach: () => () => {} };
const at = (...p) => path.join(dir, ...p);

describe("grep", () => {
  test("says how many binary and oversized files it skipped and how many lines it cut", async () => {
    fs.mkdirSync(at("g"));
    fs.writeFileSync(at("g", "bin.dat"), Buffer.concat([Buffer.from("needle\n"), Buffer.from([0, 1, 2])]));
    fs.writeFileSync(at("g", "big.txt"), `needle\n${"x".repeat(1_000_000)}\n`);
    fs.writeFileSync(at("g", "long.txt"), `needle ${"y".repeat(400)}\n`);
    fs.writeFileSync(at("g", "short.txt"), "needle\n");
    assert.equal(
      await grep.run({ pattern: "needle", path: "g" }, ctx),
      `g/long.txt:1: needle ${"y".repeat(293)}…\ng/short.txt:1: needle\n` +
        "[skipped 1 binary file, 1 file over 1,000,000 characters; 1 line cut at 300 characters]",
    );
  });

  test("stops at 200 matches, and says so only when there are more", async () => {
    fs.mkdirSync(at("m"));
    fs.writeFileSync(at("m", "a.txt"), "hit\n".repeat(200));
    const exact = await grep.run({ pattern: "hit", path: "m" }, ctx);
    assert.equal(exact.split("\n").length, 200);
    assert.doesNotMatch(exact, /\[/);
    fs.writeFileSync(at("m", "b.txt"), "hit\n");
    const lines = (await grep.run({ pattern: "hit", path: "m" }, ctx)).split("\n");
    assert.equal(lines.length, 201);
    assert.equal(lines.at(-1), "[stopped at 200 matches]");
  });

  test("searches one file given as the path, and refuses a path that does not exist", async () => {
    fs.writeFileSync(at("one.txt"), "a\nneedle\n");
    assert.equal(await grep.run({ pattern: "needle", path: "one.txt" }, ctx), "one.txt:2: needle");
    await assert.rejects(grep.run({ pattern: "x", path: "nope" }, ctx), /No such file or directory: nope/);
  });

  test("grep and glob say how many directories they could not list", async () => {
    // As with a directory the user may not read.
    class Locked extends LocalExecutor {
      async list(p) {
        if (path.basename(p) === "locked") throw Object.assign(new Error("EACCES: permission denied"), { code: "EACCES" });
        return super.list(p);
      }
    }
    fs.mkdirSync(at("l", "locked"), { recursive: true });
    fs.writeFileSync(at("l", "a.txt"), "needle\n");
    const lctx = { ...ctx, exec: new Locked(dir) };
    assert.equal(await grep.run({ pattern: "needle", path: "l" }, lctx), "l/a.txt:1: needle\n[skipped 1 unreadable directory]");
    assert.equal(await glob.run({ pattern: "l/**" }, lctx), "l/a.txt\n[skipped 1 unreadable directory]");
  });
});

describe("glob", () => {
  test("stops at 500 paths, and says so only when there are more", async () => {
    fs.mkdirSync(at("many"));
    for (let i = 0; i < 500; i++) fs.writeFileSync(at("many", `f${String(i).padStart(3, "0")}.log`), "");
    const exact = await glob.run({ pattern: "*.log" }, ctx);
    assert.equal(exact.split("\n").length, 500);
    assert.doesNotMatch(exact, /\[/);
    fs.writeFileSync(at("many", "g.log"), "");
    const lines = (await glob.run({ pattern: "*.log" }, ctx)).split("\n");
    assert.equal(lines.length, 501);
    assert.equal(lines.at(-1), "[stopped at 500 files]");
  });
});

describe("shell, read and ls", () => {
  test("shell keeps the start and end of long output and says how much it left out", async () => {
    const fake = { exec: async () => ({ stdout: "a".repeat(25_000), stderr: "b".repeat(10_001), exitCode: 0 }) };
    const r = await shell.run({ command: "x" }, { ...ctx, exec: fake });
    assert.match(
      r,
      /^Exit code: 0\n\nstdout:\na{12000}\n\n\.\.\. \[5000 characters omitted\] \.\.\.\n\na{8000}\n\nstderr:\nb{6000}\n\n\.\.\. \[1 character omitted\] \.\.\.\n\nb{4000}$/,
    );
  });

  test("a shell command that reads stdin gets end of file at once", async () => {
    const r = await shell.run({ command: `node -e "process.stdin.on('data',()=>{}).on('end',()=>console.log('eof'))"`, timeout_seconds: 30 }, ctx);
    assert.match(r, /^Exit code: 0\n\nstdout:\neof/);
  });

  test("read and ls keep the start and end of a long result and say how much they left out", async () => {
    fs.writeFileSync(at("wide.txt"), `${"r".repeat(40_000)}\n`);
    assert.match(await read.run({ path: "wide.txt" }, ctx), /^1\tr+\n\n\.\.\. \[10002 characters omitted\] \.\.\.\n\nr+$/);
    fs.mkdirSync(at("crowd"));
    for (let i = 0; i < 300; i++) fs.writeFileSync(at("crowd", `${String(i).padStart(3, "0")}${"n".repeat(120)}`), "");
    assert.match(await ls.run({ path: "crowd" }, ctx), /\n\n\.\.\. \[\d+ characters omitted\] \.\.\.\n\n/);
  });
});

describe("descriptions", () => {
  test("state each limit", () => {
    for (const re of [/at most 200 matches/, /lines over 300 characters are cut/, /files over 1,000,000 characters/, /\.git, node_modules/])
      assert.match(grep.description, re);
    for (const re of [/at most 500 paths/, /\.git, node_modules/]) assert.match(glob.description, re);
    for (const re of [/stdin is empty/, /Default timeout 120 seconds, at most 3600/, /20,000 characters \(stdout\) or 10,000 \(stderr\)/])
      assert.match(shell.description, re);
    assert.match(read.description, /30,000 characters/);
    assert.match(ls.description, /30,000 characters/);
  });
});
