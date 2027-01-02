// Adding to a memory file and taking a line out again (config/memory-write.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { MEMORY_LIMIT, readMemory } from "../dist/config/memory.js";
import { addToMemory, removeFromMemory, restoreToMemory } from "../dist/config/memory-write.js";
import { tmp } from "./cli-harness.mjs";

const NOW = new Date(2026, 0, 5, 23, 59);
const place = () => {
  const [home, cwd] = [tmp(), tmp()];
  const file = path.join(home, "memory.md");
  return { home, cwd, file, add: (text, level = "global") => addToMemory(home, cwd, level, text, NOW), now: () => fs.readFileSync(file, "utf8") };
};

describe("addToMemory()", () => {
  test("a dated line at the end, on one line and without what can't be seen; the rest of the file stays", () => {
    const { home, cwd, file, add, now } = place();
    assert.deepEqual(add("  port\n 4000\u200b\x1b "), { level: "global", line: "- 2026-01-05: port 4000" });
    assert.equal(now(), "- 2026-01-05: port 4000\n");
    fs.writeFileSync(file, "# Mine\r\nno newline at the end");
    add("like this ✔️");
    assert.equal(now(), "# Mine\r\nno newline at the end\r\n- 2026-01-05: like this ✔️\r\n");
    assert.match(add("a\u200db \u200cc").line, /: ab c$/);
    for (const text of ["می\u200cخواهد", "👨\u200d👩\u200d👧 in commits"]) assert.ok(add(text).line.endsWith(text), "joiners belong to the spelling");
    add("here", "project");
    assert.equal(readMemory(home, cwd)[1].text, "- 2026-01-05: here\n");
  });

  test("nothing is saved, and the error says why: empty, long, secret, or there already", () => {
    const { file, add, now } = place();
    assert.throws(() => add(" \u200b "), /is empty/);
    assert.throws(() => add("x ".repeat(300)), /over 500 characters/);
    assert.throws(() => add("the password is hunter2"), /looks like a key/);
    assert.throws(() => add("the pass\u200bword is hunter2"), /looks like a key/);
    assert.ok(!fs.existsSync(file));
    fs.writeFileSync(file, "- 2025-01-01: port 4000\n* tabs\n");
    assert.throws(() => add("port 4000"), /says that already/);
    assert.throws(() => add("tabs"), /says that already/);
    assert.equal(now(), "- 2025-01-01: port 4000\n* tabs\n");
  });

  test("a full file says so and by how much, and stays as it is", () => {
    const { file, add, now } = place();
    const line = "- 2026-01-05: x\n";
    const was = "a".repeat(MEMORY_LIMIT - line.length - 1) + "\n";
    fs.writeFileSync(file, was);
    assert.throws(() => add("xyz"), /memory\.md is full\. It has 4,080 of 4,096 bytes: take out what no longer counts, 2 bytes or more/);
    assert.equal(now(), was);
    add("x");
    assert.equal(now(), was + line, "exactly the limit fits");
  });

  test("a file that can't be used is not written: not UTF-8, or a link out of pure's folder", () => {
    const { home, cwd, file, add } = place();
    const bytes = Buffer.from([0x61, 0xff, 0x0a]);
    fs.writeFileSync(file, bytes);
    assert.throws(() => add("x"), /not saved: .*memory\.md is not in UTF-8/);
    assert.deepEqual(fs.readFileSync(file), bytes);
    const outside = tmp();
    const dir = path.dirname(readMemory(home, cwd)[1].path);
    fs.mkdirSync(path.dirname(dir));
    fs.symlinkSync(outside, dir, "junction");
    assert.throws(() => add("x", "project"), /is a link out of pure's folder/);
    assert.deepEqual(fs.readdirSync(outside), []);
    fs.rmSync(dir);
    fs.rmdirSync(path.dirname(dir));
    fs.symlinkSync(outside, path.dirname(dir), "junction");
    assert.throws(() => add("x", "project"), /projects is a link out of pure's folder/);
    assert.deepEqual(fs.readdirSync(outside), [], "nor is a folder made there");
    fs.rmdirSync(outside);
    assert.throws(() => add("x", "project"), /projects is a link out of pure's folder/, "a link to nothing");
  });

  test("pure's folder is made when it is not there yet, however it is written", () => {
    const cwd = tmp();
    const written = [
      (d) => d,
      (d) => d.replaceAll("\\", "/"),
      (d) => d + path.sep,
      (d) => path.join(d, "x") + path.sep + "..",
      (d) => path.relative(process.cwd(), d),
    ];
    for (const [i, as] of written.entries()) {
      const home = path.join(tmp(), "new");
      for (const level of ["project", "global"]) addToMemory(as(home), cwd, level, "x", NOW);
      assert.deepEqual(fs.readdirSync(home).sort(), ["memory.md", "projects"], String(i));
    }
  });

  test("what somebody else wrote meanwhile stays", (t) => {
    const { file, add, now } = place();
    fs.writeFileSync(file, "one\n");
    // Another program writes between the reading and the replacing.
    const open = fs.openSync;
    let done = false;
    t.mock.method(fs, "openSync", (name, ...rest) => {
      if (!done && String(name).endsWith(".tmp")) {
        done = true;
        fs.writeFileSync(file, "one\ntheirs\n");
      }
      return open(name, ...rest);
    });
    add("mine");
    assert.ok(done);
    assert.equal(now(), "one\ntheirs\n- 2026-01-05: mine\n");
  });
});

test("removeFromMemory(): the last line that is the same to the letter, or an error", () => {
  const { home, cwd, file, add, now } = place();
  fs.writeFileSync(file, "- 2026-01-05: xy\nx\n");
  const added = add("x y");
  assert.throws(() => removeFromMemory(home, cwd, { level: "global", line: "- 2026-01-05: x" }), /has no such line/);
  removeFromMemory(home, cwd, added);
  assert.equal(now(), "- 2026-01-05: xy\nx\n");
  assert.throws(() => removeFromMemory(home, cwd, added), /has no such line/);
});

test("restoreToMemory(): a line that was taken out stands where it was, as it was", () => {
  const { home, cwd, file, now } = place();
  for (const all of ["# mine\n\n- 2026-01-05: x\nby hand\n", "a\r\nb\r\nc\r\n", `${"long ".repeat(200)}\nb\n`, "a\rb\nc\n", "a\r\r\nb\r\n"]) {
    for (const line of all.split(/\r?\n/).filter(Boolean)) {
      fs.writeFileSync(file, all);
      const removed = removeFromMemory(home, cwd, { level: "global", line });
      assert.ok(!now().split(/\r?\n/).includes(line));
      restoreToMemory(home, cwd, removed);
      assert.equal(now(), all);
    }
  }
  // The file has become shorter meanwhile, and lost its last line end.
  fs.writeFileSync(file, "a");
  restoreToMemory(home, cwd, { level: "global", line: "z", at: 9 });
  assert.equal(now(), "a\nz\n");
  assert.throws(() => restoreToMemory(home, cwd, { level: "global", line: "z\ny", at: 0 }), /one line/);
});
