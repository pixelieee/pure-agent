// Replacing a file as a whole: what is left when it works, and when it does not.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { replaceFile, sweepTemporary } from "../dist/common/replace-file.js";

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
    replaceFile(path.join(dir, "dangling"), bytes("three"), { mode: 0o600 });
    assert.equal(fs.readFileSync(path.join(dir, "new"), "utf8"), "three");
    assert.equal(fs.statSync(path.join(dir, "new")).mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(file, "utf8"), "two");
    assert.equal(fs.statSync(file).mode & 0o777, 0o664);
    assert.ok(fs.lstatSync(path.join(dir, "link")).isSymbolicLink());
  });

  test("the new content is never readable by more people than the file", { skip: process.platform === "win32" }, (t) => {
    const file = path.join(tmp(), "a");
    fs.writeFileSync(file, "one", { mode: 0o600 });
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

  test("transient rename locks retry atomically without writing in place (#401)", (t) => {
    for (const code of ["EBUSY", "EPERM"]) {
      const dir = tmp();
      const file = path.join(dir, "a");
      fs.writeFileSync(file, "one");
      const realRename = fs.renameSync;
      const realWrite = fs.writeFileSync;
      let renameCalls = 0;
      const inPlaceWrites = [];
      const renameMock = t.mock.method(fs, "renameSync", (from, to) => {
        if (++renameCalls <= 2) throw Object.assign(new Error(code), { code });
        return realRename(from, to);
      });
      const writeMock = t.mock.method(fs, "writeFileSync", (target, ...rest) => {
        if (typeof target !== "number") inPlaceWrites.push(String(target));
        return realWrite(target, ...rest);
      });
      try {
        assert.equal(replaceFile(file, bytes("two"), { orInPlace: true }), true);
        assert.equal(renameCalls, 3);
        assert.deepEqual(inPlaceWrites, []);
        assert.equal(fs.readFileSync(file, "utf8"), "two");
        assert.deepEqual(fs.readdirSync(dir), ["a"]);
      } finally {
        renameMock.mock.restore();
        writeMock.mock.restore();
      }
    }
  });

  test("exhausted rename locks remove the temp file and fall back in place only when asked (#401)", (t) => {
    for (const code of ["EBUSY", "EPERM"]) {
      const dir = tmp();
      const file = path.join(dir, "a");
      fs.writeFileSync(file, "one");
      const realWrite = fs.writeFileSync;
      const inPlaceWrites = [];
      const renamed = failing(t, code);
      const writeMock = t.mock.method(fs, "writeFileSync", (target, ...rest) => {
        if (typeof target !== "number") inPlaceWrites.push(String(target));
        return realWrite(target, ...rest);
      });
      try {
        // Without orInPlace: rethrows after retries, leaves original untouched, cleans up temp.
        assert.throws(() => replaceFile(file, bytes("two")), { code });
        assert.equal(renamed.mock.calls.length, 5);
        assert.deepEqual(inPlaceWrites, []);
        assert.equal(fs.readFileSync(file, "utf8"), "one");
        assert.deepEqual(fs.readdirSync(dir), ["a"]);

        // With orInPlace and still() turning false before fallback: cleans up temp, does not write in place.
        let checks = 0;
        assert.equal(replaceFile(file, bytes("two"), { orInPlace: true, still: () => ++checks <= 5 }), false);
        assert.deepEqual(inPlaceWrites, []);
        assert.equal(fs.readFileSync(file, "utf8"), "one");
        assert.deepEqual(fs.readdirSync(dir), ["a"]);

        // With orInPlace: removes temp file and writes in place after retries are exhausted.
        assert.equal(replaceFile(file, bytes("two"), { orInPlace: true }), true);
        assert.equal(inPlaceWrites.length, 1);
        assert.equal(fs.readFileSync(file, "utf8"), "two");
        assert.deepEqual(fs.readdirSync(dir), ["a"]);
      } finally {
        renamed.mock.restore();
        writeMock.mock.restore();
      }
    }
  });

  test("preserves the primary rename error when temp removal also fails (#401)", (t) => {
    const dir = tmp();
    const file = path.join(dir, "a");
    fs.writeFileSync(file, "one");
    const realRm = fs.rmSync;
    const renamed = failing(t, "EBUSY");
    const rmMock = t.mock.method(fs, "rmSync", () => {
      throw Object.assign(new Error("cleanup EPERM"), { code: "EPERM" });
    });
    try {
      assert.throws(() => replaceFile(file, bytes("two")), { code: "EBUSY" });
      assert.equal(renamed.mock.calls.length, 5);
      assert.equal(fs.readFileSync(file, "utf8"), "one");
    } finally {
      renamed.mock.restore();
      rmMock.mock.restore();
      for (const name of fs.readdirSync(dir)) {
        if (name.endsWith(".tmp")) realRm(path.join(dir, name), { force: true });
      }
    }
  });

  test("disk error during temp removal after exhausted rename locks aborts in-place fallback (#401)", (t) => {
    for (const code of ["ENOSPC", "EDQUOT", "EIO"]) {
      const dir = tmp();
      const file = path.join(dir, "a");
      fs.writeFileSync(file, "one");
      const realRm = fs.rmSync;
      const realWrite = fs.writeFileSync;
      const inPlaceWrites = [];
      const renamed = failing(t, "EBUSY");
      const writeMock = t.mock.method(fs, "writeFileSync", (target, ...rest) => {
        if (typeof target !== "number") inPlaceWrites.push(String(target));
        return realWrite(target, ...rest);
      });
      const rmMock = t.mock.method(fs, "rmSync", () => {
        throw Object.assign(new Error(code), { code });
      });
      try {
        assert.throws(() => replaceFile(file, bytes("two"), { orInPlace: true }), { code });
        assert.deepEqual(inPlaceWrites, []);
        assert.equal(fs.readFileSync(file, "utf8"), "one");
        assert.throws(() => replaceFile(file, bytes("two"), { orInPlace: true, still: () => false }), { code });
        assert.deepEqual(inPlaceWrites, []);
        assert.equal(fs.readFileSync(file, "utf8"), "one");
      } finally {
        renamed.mock.restore();
        writeMock.mock.restore();
        rmMock.mock.restore();
        for (const name of fs.readdirSync(dir)) {
          if (name.endsWith(".tmp")) realRm(path.join(dir, name), { force: true });
        }
      }
    }
  });

  test("a still guard that turns false during a locked rename stops retrying and leaves the file (#401)", (t) => {
    const dir = tmp();
    const file = path.join(dir, "a");
    fs.writeFileSync(file, "one");
    let stillCalls = 0;
    const renamed = failing(t, "EBUSY");
    assert.equal(
      replaceFile(file, bytes("two"), {
        orInPlace: true,
        still: () => ++stillCalls === 1,
      }),
      false,
    );
    assert.equal(renamed.mock.calls.length, 1);
    assert.equal(stillCalls, 2);
    assert.equal(fs.readFileSync(file, "utf8"), "one");
    assert.deepEqual(fs.readdirSync(dir), ["a"]);
  });

  test("a missing parent folder with a long filename does not fall back to writing in place (#401)", (t) => {
    const file = path.join(tmp(), "missing", `${"w".repeat(249)}.jsonl`);
    const realWrite = fs.writeFileSync;
    const inPlaceWrites = [];
    t.mock.method(fs, "writeFileSync", (target, ...rest) => {
      if (typeof target !== "number") inPlaceWrites.push(String(target));
      return realWrite(target, ...rest);
    });
    assert.throws(() => replaceFile(file, bytes("two"), { orInPlace: true }), { code: "ENOENT" });
    assert.deepEqual(inPlaceWrites, []);
  });

  test("a folder that denies new temporary files falls back to writing in place when asked and still allows it (#401)", (t) => {
    for (const code of ["EACCES", "EROFS", "ENAMETOOLONG"]) {
      const dir = tmp();
      const file = path.join(dir, "a");
      fs.writeFileSync(file, "one");
      const realOpen = fs.openSync;
      const openMock = t.mock.method(fs, "openSync", (target, flags, ...rest) => {
        if (String(target).endsWith(".tmp")) throw Object.assign(new Error(code), { code });
        return realOpen(target, flags, ...rest);
      });
      try {
        assert.throws(() => replaceFile(file, bytes("two")), { code });
        assert.equal(fs.readFileSync(file, "utf8"), "one");
        assert.equal(replaceFile(file, bytes("two"), { orInPlace: true, still: () => false }), false);
        assert.equal(fs.readFileSync(file, "utf8"), "one");
        assert.equal(replaceFile(file, bytes("two"), { orInPlace: true }), true);
        assert.equal(fs.readFileSync(file, "utf8"), "two");
        assert.deepEqual(fs.readdirSync(dir), ["a"]);
      } finally {
        openMock.mock.restore();
      }
    }
  });

  test("a link to nothing: the file that is made has the mode asked for", (t) => {
    const file = path.join(tmp(), "a");
    // On any system, also one where the user may make no links.
    t.mock.method(fs, "lstatSync", () => ({ isFile: () => false }));
    const written = t.mock.method(fs, "writeFileSync", () => {});
    replaceFile(file, bytes("one"), { mode: 0o600 });
    assert.deepEqual(written.mock.calls[0].arguments, [file, bytes("one"), { mode: 0o600 }]);
  });

  test("two processes with one pid do not share a temporary file", (t) => {
    const file = path.join(tmp(), "a");
    const moved = t.mock.method(fs, "renameSync");
    replaceFile(file, bytes("one"));
    replaceFile(file, bytes("two"));
    const [one, two] = moved.mock.calls.map((c) => c.arguments[0]);
    assert.notEqual(one, two);
  });

  test("the sweep takes the old temporary files of one file, and does not mind a folder that can't be listed", () => {
    const dir = tmp();
    const names = ["a.json.1.tmp", "a.json.12-0a1b2c3d.tmp", "b.json.1.tmp", "a.json", "a.json.tmp", "a.json.backup.2024.tmp", "a.json.2024-12.tmp"];
    for (const name of names) {
      fs.writeFileSync(path.join(dir, name), "");
      fs.utimesSync(path.join(dir, name), new Date(0), new Date(0));
    }
    sweepTemporary(dir, "a.json");
    assert.deepEqual(fs.readdirSync(dir), ["a.json", "a.json.2024-12.tmp", "a.json.backup.2024.tmp", "a.json.tmp", "b.json.1.tmp"]);
    sweepTemporary(path.join(dir, "a.json"));
    sweepTemporary(path.join(dir, "none"));
  });

  test("a full disk never costs the old content", (t) => {
    const file = path.join(tmp(), "a");
    fs.writeFileSync(file, "one");
    failing(t, "ENOSPC");
    assert.throws(() => replaceFile(file, bytes("two"), { orInPlace: true }), { code: "ENOSPC" });
    assert.equal(fs.readFileSync(file, "utf8"), "one");
  });
});
