// Oversized MCP output spill files: collision resistance, async writes, linked-root handling, and 7-day cleanup.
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

  test("exclusive create retries on EEXIST and sanitizes server/tool segments (#403)", async () => {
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

  test("writes through a linked mcp-output folder while refusing to delete inside it (#403)", async () => {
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
    const written = await linkedSpill("through-junction", { server: "srv", tool: "t" });
    await linkedSpill.flush();
    assert.equal(path.dirname(written), linked);
    assert.equal(fs.readFileSync(written, "utf8"), "through-junction");
    assert.equal(fs.existsSync(path.join(target, path.basename(written))), true);
    // Expired file in linked root is NOT deleted.
    assert.equal(fs.existsSync(path.join(target, "1700000000001-srv-tool-deadbeef.txt")), true);

    const out = await toOutput({ content: [{ type: "text", text: "Z".repeat(INLINE_CHARS + 100) }] }, (t) =>
      linkedSpill(t, { server: "srv", tool: "t" }),
    );
    assert.match(String(out), /all of it is in .+\]$/);

    await assert.rejects(() => createMcpSpill(fileRoot)("payload", { server: "srv", tool: "t" }));
    await pruneMcpOutput(linked, { maxAgeMs: 86_400_000, now });
    await pruneMcpOutput(fileRoot, { maxAgeMs: 86_400_000, now });
    assert.equal(fs.existsSync(path.join(target, "1700000000001-srv-tool-deadbeef.txt")), true);
  });

  test("age-only cleanup removes expired spills while preserving recent files, non-spill names, dirs, and symlinks (#403)", async (t) => {
    const dir = tmp();
    const outside = tmp();
    const now = Date.now();
    const maxAgeMs = 7 * 86_400_000;
    const old = now - maxAgeMs - 60_000;
    const preserved = [
      "notes.txt",
      "2026-04-01-report.txt",
      "20260401123000-meeting-notes.txt",
      "1700000000000-single.txt",
      "1700000000000-srv-tool.json",
      "1700000000000-_notes-backup.txt",
    ];
    for (const name of ["1700000000001-srv-tool-deadbeef.txt", "1700000000002-my-srv-tool.txt", "1700000000003-srv-.txt", ...preserved])
      seedFile(dir, name, "x", old);

    // Recent files (even >200 of them and older than 10 minutes) must NEVER be evicted before maxAgeMs.
    const recent = [];
    for (let i = 0; i < 210; i++) {
      const name = `1700000000004-srv-tool-${i.toString(16).padStart(8, "0")}.txt`;
      seedFile(dir, name, "recent", now - 2 * 3_600_000);
      recent.push(name);
    }

    const subDir = "1700000000000-srv-dir-11111111.txt";
    const symlinkName = "1700000000000-srv-link-22222222.txt";
    fs.mkdirSync(path.join(dir, subDir));
    const externalTarget = seedFile(outside, "precious.txt", "do-not-delete", old);
    if (process.platform !== "win32") fs.symlinkSync(externalTarget, path.join(dir, symlinkName));
    else {
      seedFile(dir, symlinkName, "mock-link", old);
      const realLstat = fs.promises.lstat;
      t.mock.method(fs.promises, "lstat", async (p, ...rest) =>
        path.basename(String(p)) === symlinkName
          ? { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true, mtimeMs: 0 }
          : realLstat.call(fs.promises, p, ...rest),
      );
    }

    const spill = createMcpSpill(dir, { maxAgeMs, now: () => now });
    const written = await spill("fresh-output", { server: "srv", tool: "tool" });
    await spill.flush();
    assert.deepEqual(fs.readdirSync(dir).sort(), [...preserved, ...recent, subDir, symlinkName, path.basename(written)].sort());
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
