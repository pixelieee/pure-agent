// Replacing a file as a whole: what is left when it works, and when it does not.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { replaceFile } from "../dist/common/replace-file.js";

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-replace-")));
const bytes = (s) => Buffer.from(s, "utf8");
const failing = (t, code) =>
  t.mock.method(fs, "renameSync", () => {
    throw Object.assign(new Error(code), { code });
  });

describe("replaceFile", () => {
  test("makes a file, replaces it, and leaves nothing beside it", () => {
    const dir = tmp();
    const file = path.join(dir, "a.jsonl");
    replaceFile(file, bytes("one"), { mode: 0o600 });
    if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    replaceFile(file, bytes("two"));
    assert.equal(fs.readFileSync(file, "utf8"), "two");
    assert.deepEqual(fs.readdirSync(dir), ["a.jsonl"]);
  });

  test("an existing file keeps its mode, and a link stays a link", { skip: process.platform === "win32" }, () => {
    const dir = tmp();
    const file = path.join(dir, "a");
    fs.writeFileSync(file, "one");
    fs.chmodSync(file, 0o664);
    fs.symlinkSync("a", path.join(dir, "link"));
    replaceFile(path.join(dir, "link"), bytes("two"), { mode: 0o600 });
    fs.symlinkSync("new", path.join(dir, "dangling"));
    replaceFile(path.join(dir, "dangling"), bytes("three"));
    assert.equal(fs.readFileSync(path.join(dir, "new"), "utf8"), "three");
    assert.equal(fs.readFileSync(file, "utf8"), "two");
    assert.equal(fs.statSync(file).mode & 0o777, 0o664);
    assert.ok(fs.lstatSync(path.join(dir, "link")).isSymbolicLink());
  });

  test("the new content is never readable by more people than the file", { skip: process.platform === "win32" }, (t) => {
    const file = path.join(tmp(), "a");
    fs.writeFileSync(file, "one", { mode: 0o600 });
    fs.writeFileSync(`${file}.${process.pid}.tmp`, "left over", { mode: 0o644 });
    const modes = [];
    const flush = fs.fsyncSync;
    t.mock.method(fs, "fsyncSync", (fd) => (modes.push(fs.fstatSync(fd).mode & 0o777), flush(fd)));
    replaceFile(file, bytes("two"));
    assert.deepEqual([...modes, fs.statSync(file).mode & 0o777], [0o600, 0o600]);
  });

  test("a file of another owner stays theirs, or is written in place", { skip: process.platform === "win32" }, (t) => {
    const file = path.join(tmp(), "a");
    fs.writeFileSync(file, "one");
    const { uid, gid, ino } = fs.statSync(file);
    const real = fs.fstatSync;
    t.mock.method(fs, "fstatSync", (fd) => Object.assign(real(fd), { uid: uid + 1 }));
    const chown = t.mock.method(fs, "fchownSync", () => {
      throw Object.assign(new Error("EPERM"), { code: "EPERM" });
    });
    replaceFile(file, bytes("two"), { orInPlace: true });
    assert.deepEqual(chown.mock.calls[0].arguments.slice(1), [uid, gid]);
    assert.equal(fs.readFileSync(file, "utf8"), "two");
    assert.equal(fs.statSync(file).ino, ino);
  });

  test("a read-only file is not replaced", { skip: process.getuid?.() === 0 }, () => {
    const file = path.join(tmp(), "a");
    fs.writeFileSync(file, "one");
    fs.chmodSync(file, 0o444);
    assert.throws(() => replaceFile(file, bytes("two"), { orInPlace: true }));
    assert.equal(fs.readFileSync(file, "utf8"), "one");
    fs.chmodSync(file, 0o644);
  });

  test("something that is not a regular file is written to, not replaced", { skip: process.platform === "win32" }, () => {
    replaceFile("/dev/null", bytes("x"));
    assert.ok(fs.statSync("/dev/null").isCharacterDevice());
  });

  test("a file that can't be replaced keeps its content, or is written in place when asked", (t) => {
    const dir = tmp();
    const file = path.join(dir, "a");
    fs.writeFileSync(file, "one");
    failing(t, "EPERM");
    assert.throws(() => replaceFile(file, bytes("two")), { code: "EPERM" });
    assert.equal(fs.readFileSync(file, "utf8"), "one");
    replaceFile(file, bytes("two"), { orInPlace: true });
    assert.equal(fs.readFileSync(file, "utf8"), "two");
    assert.deepEqual(fs.readdirSync(dir), ["a"]);
  });

  test("a full disk never costs the old content", (t) => {
    const file = path.join(tmp(), "a");
    fs.writeFileSync(file, "one");
    failing(t, "ENOSPC");
    assert.throws(() => replaceFile(file, bytes("two"), { orInPlace: true }), { code: "ENOSPC" });
    assert.equal(fs.readFileSync(file, "utf8"), "one");
  });
});
