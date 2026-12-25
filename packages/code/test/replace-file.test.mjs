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
    assert.equal(fs.readFileSync(file, "utf8"), "two");
    assert.equal(fs.statSync(file).mode & 0o777, 0o664);
    assert.ok(fs.lstatSync(path.join(dir, "link")).isSymbolicLink());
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
