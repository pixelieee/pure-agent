// Oversized MCP output spill files: collision resistance, async writes, root/entry safety, and background retention.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { INLINE_CHARS, toOutput } from "@pure-agent/mcp";
import { createMcpSpill, pruneMcpOutput } from "../dist/common/mcp-output.js";

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-mcp-output-")));
const seedFile = (dir, name, content, mtimeMs) => {
  const full = path.join(dir, name);
  fs.writeFileSync(full, content, "utf8");
  fs.utimesSync(full, new Date(mtimeMs), new Date(mtimeMs));
  return full;
};

describe("mcp-output spill", () => {
  test("same-millisecond concurrent spills produce distinct files with intact contents (#403)", async (t) => {
    const dir = path.join(tmp(), "mcp-output");
    t.mock.method(fs, "writeFileSync", () => {
      throw new Error("sync writeFileSync must not be called");
    });
    t.mock.method(fs, "mkdirSync", () => {
      throw new Error("sync mkdirSync must not be called");
    });
    const spill = createMcpSpill(dir, { now: () => 1_700_000_000_000 });
    const payloads = Array.from({ length: 12 }, (_, i) => `payload-${i}-${"x".repeat(64)}`);
    const files = await Promise.all(payloads.map((text) => spill(text, { server: "fx", tool: "big/tool" })));
    await spill.flush();
    assert.equal(new Set(files).size, payloads.length);
    for (let i = 0; i < payloads.length; i++) {
      assert.equal(path.dirname(files[i]), dir);
      assert.match(path.basename(files[i]), /^1700000000000-fx-big_tool-[\da-f]{8}\.txt$/);
      assert.equal(fs.readFileSync(files[i], "utf8"), payloads[i]);
      if (process.platform !== "win32") assert.equal(fs.statSync(files[i]).mode & 0o777, 0o600);
    }
    if (process.platform !== "win32") assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
  });

  test("exclusive create retries on EEXIST and sanitizes server/tool segments to production grammar (#403)", async () => {
    const dir = tmp();
    const ids = ["aaaaaaaa", "aaaaaaaa", "bbbbbbbb", "12345678", "87654321"];
    let index = 0;
    const spill = createMcpSpill(dir, { now: () => 1_700_000_000_000, randomId: () => ids[index++] ?? "cccccccc" });
    const first = await spill("first-output", { server: "srv", tool: "run" });
    const second = await spill("second-output", { server: "srv", tool: "run" });
    const safe = await spill("data", { server: "../evil/srv", tool: "a\\b:c?d" });
    const fallback = await spill("data2", { server: "___", tool: "" });
    await spill.flush();
    assert.notEqual(first, second);
    assert.equal(fs.readFileSync(first, "utf8"), "first-output");
    assert.equal(fs.readFileSync(second, "utf8"), "second-output");
    assert.equal(path.dirname(safe), dir);
    assert.equal(path.basename(safe), "1700000000000-evil_srv-a_b_c_d-12345678.txt");
    assert.equal(path.basename(fallback), "1700000000000-server-_-87654321.txt");
  });

  test("refuses symlink/junction or non-directory spill roots on both write and prune (#403)", async () => {
    const base = tmp();
    const target = path.join(base, "target");
    const linked = path.join(base, "linked-mcp-output");
    const fileRoot = path.join(base, "not-a-dir");
    const now = Date.now();
    fs.mkdirSync(target);
    fs.writeFileSync(fileRoot, "plain-file");
    seedFile(target, "1700000000001-srv-tool-deadbeef.txt", "keep-me", now - 30 * 86_400_000);
    fs.symlinkSync(target, linked, process.platform === "win32" ? "junction" : "dir");

    const linkedSpill = createMcpSpill(linked, { maxAgeMs: 86_400_000, now: () => now });
    await assert.rejects(() => linkedSpill("payload", { server: "srv", tool: "t" }));
    await assert.rejects(() => createMcpSpill(fileRoot)("payload", { server: "srv", tool: "t" }));
    const out = await toOutput({ content: [{ type: "text", text: "Z".repeat(INLINE_CHARS + 100) }] }, (t) =>
      linkedSpill(t, { server: "srv", tool: "t" }),
    );
    assert.match(String(out), /\[output cut: the first 20000 of 20100 characters\]$/);
    await pruneMcpOutput(linked, { maxAgeMs: 86_400_000, maxFiles: 0, graceMs: 0, now });
    await pruneMcpOutput(fileRoot, { maxAgeMs: 86_400_000, maxFiles: 0, graceMs: 0, now });
    assert.deepEqual(fs.readdirSync(target), ["1700000000001-srv-tool-deadbeef.txt"]);
  });

  test("age retention deletes valid new and legacy spills while preserving invalid-grammar and recent files (#403)", async () => {
    const dir = tmp();
    const now = Date.now();
    const maxAgeMs = 86_400_000;
    const old = now - maxAgeMs - 60_000;
    const invalid = [
      "1700000000000-_notes-backup.txt",
      "1700000000000-_notes-backup-deadbeef.txt",
      "1700000000000-a__b-tool-deadbeef.txt",
      `1700000000000-${"a".repeat(65)}-notes.txt`,
      `1700000000000-${"a".repeat(33)}-notes-deadbeef.txt`,
    ];
    for (const name of ["1700000000001-srv-tool-deadbeef.txt", "1700000000002-my-srv-tool.txt", "1700000000003-srv-.txt", ...invalid])
      seedFile(dir, name, "x", old);
    seedFile(dir, "1700000000004-srv-tool-cafebabe.txt", "recent", now - 3_600_000);

    const spill = createMcpSpill(dir, { maxAgeMs, maxFiles: 50, now: () => now });
    const written = await spill("fresh-output", { server: "srv", tool: "tool" });
    await spill.flush();
    assert.deepEqual(fs.readdirSync(dir).sort(), [...invalid, "1700000000004-srv-tool-cafebabe.txt", path.basename(written)].sort());
  });

  test("count-cap eviction removes oldest spills while preserving grace-window, unrelated files, dirs, and symlinks (#403)", async (t) => {
    const dir = tmp();
    const outside = tmp();
    const now = Date.now();
    const ancient = now - 99 * 86_400_000;
    const unrelated = ["notes.txt", "2026-04-01-report.txt", "1700000000000-single.txt", "1700000000000-srv-tool.json"];
    const active = ["1700000000003-srv-tool-00000003.txt", "1700000000004-srv-tool-00000004.txt"];
    seedFile(dir, "1700000000001-srv-tool-00000001.txt", "x", now - 60 * 60_000);
    seedFile(dir, "1700000000002-srv-tool-00000002.txt", "x", now - 40 * 60_000);
    for (const [i, name] of active.entries()) seedFile(dir, name, "x", now - (60 - i * 30) * 1000);
    for (const name of unrelated) seedFile(dir, name, "x", ancient);
    const subDir = "1700000000000-srv-dir-11111111.txt";
    const symlinkName = "1700000000000-srv-link-22222222.txt";
    fs.mkdirSync(path.join(dir, subDir));
    const externalTarget = seedFile(outside, "precious.txt", "do-not-delete", ancient);
    if (process.platform !== "win32") fs.symlinkSync(externalTarget, path.join(dir, symlinkName));
    else {
      seedFile(dir, symlinkName, "mock-link", ancient);
      const realLstat = fs.promises.lstat;
      t.mock.method(fs.promises, "lstat", async (p, ...rest) =>
        path.basename(String(p)) === symlinkName
          ? { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true, mtimeMs: 0 }
          : realLstat.call(fs.promises, p, ...rest),
      );
    }

    const spill = createMcpSpill(dir, { maxAgeMs: 7 * 86_400_000, maxFiles: 1, graceMs: 10 * 60_000, now: () => now });
    const written = await spill("just-written", { server: "srv", tool: "tool" });
    await spill.flush();
    assert.deepEqual(fs.readdirSync(dir).sort(), [...unrelated, ...active, subDir, symlinkName, path.basename(written)].sort());
    assert.equal(fs.readFileSync(externalTarget, "utf8"), "do-not-delete");
  });

  test("background pruning does not block spill return while readdir is suspended (#403)", async (t) => {
    const dir = tmp();
    const now = Date.now();
    seedFile(dir, "1700000000001-srv-t-00000001.txt", "expired", now - 10 * 86_400_000);
    const realReaddir = fs.promises.readdir;
    let releaseReaddir;
    let markEntered;
    const readdirEntered = new Promise((resolve) => (markEntered = resolve));
    t.mock.method(fs.promises, "readdir", async (...args) => {
      markEntered();
      await new Promise((resolve) => (releaseReaddir = resolve));
      return realReaddir.apply(fs.promises, args);
    });
    const spill = createMcpSpill(dir, { maxAgeMs: 86_400_000, now: () => now });
    const written = await spill("fast-return", { server: "srv", tool: "t" });
    assert.equal(fs.readFileSync(written, "utf8"), "fast-return");
    await readdirEntered;
    assert.equal(fs.existsSync(path.join(dir, "1700000000001-srv-t-00000001.txt")), true);
    releaseReaddir();
    await spill.flush();
    assert.equal(fs.existsSync(path.join(dir, "1700000000001-srv-t-00000001.txt")), false);
  });

  test("O(1) cursor rotates past >2000 busy files and catches late recovery (#403)", async (t) => {
    // Part 1: real disk wrap + late unlock recovery.
    const dir = tmp();
    let clock = Date.now();
    const old = clock - 10 * 86_400_000;
    const names = Array.from({ length: 5 }, (_, i) => `170000000000${i + 1}-srv-t-0000000${i + 1}.txt`);
    for (let i = 0; i < names.length; i++) seedFile(dir, names[i], `f${i}`, old - (5 - i) * 1000);
    const busy = new Set(names);
    const realUnlink = fs.promises.unlink;
    const unlinkMock = t.mock.method(fs.promises, "unlink", async (p) => {
      if (busy.has(path.basename(String(p)))) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      return realUnlink.call(fs.promises, p);
    });
    const spill = createMcpSpill(dir, { maxAgeMs: 86_400_000, maxDelete: 2, sweepIntervalMs: 1000, now: () => clock });
    const step = async (tag) => {
      clock += 1000;
      await spill(tag, { server: "srv", tool: "t" });
      await spill.flush();
    };
    for (const s of ["s1", "s2", "s3"]) await step(s);
    assert.equal(fs.existsSync(path.join(dir, names[4])), true);
    busy.delete(names[4]);
    for (const s of ["s4", "s5"]) await step(s);
    assert.equal(fs.existsSync(path.join(dir, names[4])), false);
    unlinkMock.mock.restore();

    // Part 2: 2,500 busy + 1 removable -> deleted on sweep 6 at maxDelete=500.
    const synthetic = Array.from({ length: 2501 }, (_, i) => ({
      name: `1700000000000-srv-t-${i.toString(16).padStart(8, "0")}.txt`,
      mtimeMs: old - (2501 - i) * 1000,
    }));
    const live = new Map(synthetic.map((f) => [f.name, f.mtimeMs]));
    const removable = synthetic[2500].name;
    const okDir = { isSymbolicLink: () => false, isDirectory: () => true, isFile: () => false };
    const makeFile = (mtimeMs) => ({ isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, mtimeMs });
    const dirent = (name) => ({ name, isSymbolicLink: () => false, isDirectory: () => false });
    t.mock.method(fs.promises, "lstat", async (p) => (String(p) === "/virtual" ? okDir : makeFile(live.get(path.basename(String(p))))));
    t.mock.method(fs.promises, "readdir", async () => [...live.keys()].map(dirent));
    t.mock.method(fs.promises, "unlink", async (p) => {
      const base = path.basename(String(p));
      if (base !== removable) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      live.delete(base);
    });
    let cursor = null;
    for (let sweep = 1; sweep <= 6; sweep++) {
      cursor = await pruneMcpOutput("/virtual", { maxAgeMs: 86_400_000, maxDelete: 500, cursor, now: clock });
      assert.equal(live.has(removable), sweep < 6);
    }
  });

  test("sweeps are throttled and cleanup errors (EACCES/ENOENT/EBUSY) never break spilling (#403)", async (t) => {
    const dir = tmp();
    let clock = Date.now();
    const readdir = t.mock.method(fs.promises, "readdir");
    const spill = createMcpSpill(dir, { maxAgeMs: 60_000, sweepIntervalMs: 300_000, now: () => clock });
    await spill("one", { server: "srv", tool: "t" });
    await spill.flush();
    await spill("two", { server: "srv", tool: "t" });
    await spill.flush();
    assert.equal(readdir.mock.calls.length, 1);
    seedFile(dir, "1700000000001-srv-t-00000001.txt", "expired", clock - 120_000);
    clock += 300_000;
    await spill("three", { server: "srv", tool: "t" });
    await spill.flush();
    assert.equal(readdir.mock.calls.length, 2);
    assert.equal(fs.existsSync(path.join(dir, "1700000000001-srv-t-00000001.txt")), false);
    readdir.mock.restore();
    t.mock.method(fs.promises, "readdir", async () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    });
    const spill2 = createMcpSpill(dir, { maxAgeMs: 86_400_000, now: () => clock });
    const ok = await spill2("ok-after-eacces", { server: "srv", tool: "t" });
    await spill2.flush();
    assert.equal(fs.readFileSync(ok, "utf8"), "ok-after-eacces");
    await pruneMcpOutput(path.join(dir, "does-not-exist"));
  });

  test("integrates with @pure-agent/mcp toOutput for concurrent oversized tool results (#403)", async () => {
    const dir = tmp();
    const spill = createMcpSpill(dir, { now: () => 1_700_000_000_000 });
    const a = "A".repeat(INLINE_CHARS + 500);
    const b = "B".repeat(INLINE_CHARS + 500);
    const [outA, outB] = await Promise.all([
      toOutput({ content: [{ type: "text", text: a }] }, (text) => spill(text, { server: "docs", tool: "search" })),
      toOutput({ content: [{ type: "text", text: b }] }, (text) => spill(text, { server: "docs", tool: "search" })),
    ]);
    await spill.flush();
    const matchA = /all of it is in (.+)\]$/.exec(String(outA));
    const matchB = /all of it is in (.+)\]$/.exec(String(outB));
    assert.ok(matchA && matchB && matchA[1] !== matchB[1]);
    assert.equal(fs.readFileSync(matchA[1], "utf8"), a);
    assert.equal(fs.readFileSync(matchB[1], "utf8"), b);
  });
});
