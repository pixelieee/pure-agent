// Edge cases of read, write and grep found in review (#6): empty files, EOF, BOMs, FIFOs.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { LocalExecutor, edit, grep, read, write } from "@pure-agent/core";

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-files-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const exec = new LocalExecutor(dir);
const ctx = { exec, signal: new AbortController().signal, agent: "test", emit() {}, attach: () => () => {} };
const at = (...p) => path.join(dir, ...p);
const BOM = String.fromCharCode(0xfeff);
const BOM_BYTES = [0xef, 0xbb, 0xbf];

describe("read", () => {
  test("an offset past the last line says so and gives the line count", async () => {
    fs.writeFileSync(at("two.txt"), "a\nb\n");
    assert.equal(await read.run({ path: "two.txt", offset: 2 }, ctx), "2\tb");
    await assert.rejects(read.run({ path: "two.txt", offset: 3 }, ctx), /offset 3 is past the end of two\.txt, which has 2 lines/);
    await assert.rejects(read.run({ path: "two.txt", offset: 50 }, ctx), /past the end.*2 lines/);
  });
  test("an empty file reads as empty, unlike a file holding one newline", async () => {
    fs.writeFileSync(at("empty.txt"), "");
    fs.writeFileSync(at("newline.txt"), "\n");
    assert.equal(await read.run({ path: "empty.txt" }, ctx), "(empty file)");
    assert.equal(await read.run({ path: "newline.txt" }, ctx), "1\t");
  });
  test("a BOM is not shown in line 1, and edit and write keep it in the file", async () => {
    fs.writeFileSync(at("bom.txt"), Buffer.from([...BOM_BYTES, ...Buffer.from("hello\nworld\n")]));
    assert.equal(await read.run({ path: "bom.txt" }, ctx), "1\thello\n2\tworld");
    // The model copies line 1 as read shows it.
    await edit.run({ path: "bom.txt", old_text: "hello\nworld", new_text: "hi\nworld" }, ctx);
    assert.deepEqual([...fs.readFileSync(at("bom.txt"))], [...BOM_BYTES, ...Buffer.from("hi\nworld\n")]);
    await write.run({ path: "bom.txt", content: "new\n" }, ctx);
    assert.deepEqual([...fs.readFileSync(at("bom.txt"))], [...BOM_BYTES, ...Buffer.from("new\n")]);
    // A BOM in the content is not doubled.
    await write.run({ path: "bom.txt", content: BOM + "again\n" }, ctx);
    assert.deepEqual([...fs.readFileSync(at("bom.txt"))], [...BOM_BYTES, ...Buffer.from("again\n")]);
  });
});

describe("write", () => {
  test("counts lines the way read shows them", async () => {
    assert.match(await write.run({ path: "w3.txt", content: "1\n2\n3\n" }, ctx), /\(3 lines\)/);
    assert.equal(await read.run({ path: "w3.txt" }, ctx), "1\t1\n2\t2\n3\t3");
    assert.match(await write.run({ path: "w3.txt", content: "1\n2\n3" }, ctx), /\(3 lines\)/);
    assert.match(await write.run({ path: "w1.txt", content: "\n" }, ctx), /\(1 line\)/);
    assert.match(await write.run({ path: "w0.txt", content: "" }, ctx), /\(0 lines\)/);
  });
});

describe("grep", () => {
  test("the text after a final newline is not a line", async () => {
    fs.mkdirSync(at("g"));
    fs.writeFileSync(at("g", "a.txt"), "x\n");
    fs.writeFileSync(at("g", "crlf.txt"), "y\r\n");
    fs.writeFileSync(at("g", "empty.txt"), "");
    assert.equal(await grep.run({ pattern: "^$", path: "g" }, ctx), "No matches.");
    fs.writeFileSync(at("g", "blank.txt"), "x\n\ny\n");
    assert.equal(await grep.run({ pattern: "^$", path: "g" }, ctx), "g/blank.txt:2: ");
  });
  // A FIFO used to be opened with a blocking open(2): it waited in a libuv pool thread for a writer
  // that never came, so this file's process never exited and CI hung until its 10-minute limit.
  test("read and grep refuse a FIFO instead of waiting for a writer", { skip: process.platform === "win32", timeout: 5000 }, async () => {
    fs.mkdirSync(at("fifo"));
    execFileSync("mkfifo", [at("fifo", "pipe")]);
    fs.writeFileSync(at("fifo", "x.txt"), "x\n");
    await assert.rejects(read.run({ path: "fifo/pipe" }, ctx), /fifo\/pipe: not a regular file/);
    assert.equal(await grep.run({ pattern: "x", path: "fifo" }, ctx), "fifo/x.txt:1: x\n[skipped 1 unreadable file]");
  });
  test("grep returns at an abort while a read is still pending", { timeout: 5000 }, async () => {
    fs.mkdirSync(at("stuck"));
    fs.writeFileSync(at("stuck", "x.txt"), "x\n");
    const ac = new AbortController();
    // Another executor may not be able to tell a FIFO from a file: its read never settles.
    class Stuck extends LocalExecutor {
      readFile() {
        setImmediate(() => ac.abort());
        return new Promise(() => {});
      }
    }
    const res = await grep.run({ pattern: "x", path: "stuck" }, { ...ctx, exec: new Stuck(dir), signal: ac.signal });
    assert.equal(res, "No matches.\n[interrupted, so the results are partial]");
  });
});

describe("edit", () => {
  const src = "const a = 1;\nconst b = 2;\nlet c = a;\nlet d = a;\n";
  test("several edits in one call, each matched against the file as it was", async () => {
    fs.writeFileSync(at("multi.js"), src);
    const out = await edit
      .run(
        {
          path: "multi.js",
          edits: [
            { old_text: "let d = a;", new_text: "let d = b;" },
            { old_text: "const a = 1;", new_text: "const a = 10;\nconst z = 0;" },
            { old_text: "let", new_text: "var", replace_all: true },
          ],
        },
        ctx,
      )
      .catch((e) => e.message);
    // "let" occurs twice, inside "let d = a;" too: that one overlaps the first edit.
    assert.match(out, /edits\[0\] and edits\[2\] overlap in multi\.js/);
    assert.equal(fs.readFileSync(at("multi.js"), "utf8"), src, "nothing is written when one edit fails");
    assert.equal(
      await edit
        .run(
          {
            path: "multi.js",
            edits: [
              { old_text: "let d = a;", new_text: "let d = b;" },
              { old_text: "const a = 1;", new_text: "const a = 10;\nconst z = 0;" },
              { old_text: "const", new_text: "var", replace_all: true },
            ],
          },
          ctx,
        )
        .catch((e) => e.message),
      "edits[1] and edits[2] overlap in multi.js. Merge them into one edit.",
    );
    assert.equal(
      await edit.run(
        {
          path: "multi.js",
          edits: [
            { old_text: "let d = a;", new_text: "let d = b;" },
            { old_text: "const a = 1;", new_text: "const a = 10;\nconst z = 0;" },
            { old_text: "= 2", new_text: "= 20" },
          ],
        },
        ctx,
      ),
      "Edited multi.js (3 replacements).",
    );
    assert.equal(fs.readFileSync(at("multi.js"), "utf8"), "const a = 10;\nconst z = 0;\nconst b = 20;\nlet c = a;\nlet d = b;\n");
  });

  test("an edit that is missing or not unique is named by its index, and nothing is written", async () => {
    fs.writeFileSync(at("multi2.js"), src);
    const run = (edits) => edit.run({ path: "multi2.js", edits }, ctx).catch((e) => e.message);
    assert.match(
      await run([
        { old_text: "const a", new_text: "x" },
        { old_text: "nope", new_text: "y" },
      ]),
      /^edits\[1\]\.old_text not found in multi2\.js/,
    );
    assert.match(
      await run([
        { old_text: "const a", new_text: "x" },
        { old_text: "let", new_text: "y" },
      ]),
      /^edits\[1\]\.old_text occurs 2 times/,
    );
    assert.match(await run([{ old_text: "", new_text: "y" }]), /^old_text must not be empty/);
    assert.match(await run([]), /edits must contain at least one replacement/);
    assert.equal(fs.readFileSync(at("multi2.js"), "utf8"), src);
  });

  test("CRLF files keep their line endings across several edits", async () => {
    fs.writeFileSync(at("multi.txt"), "one\r\ntwo\r\nthree\r\n");
    await edit.run(
      {
        path: "multi.txt",
        edits: [
          { old_text: "one\ntwo", new_text: "uno\ndos" },
          { old_text: "three", new_text: "tres\nquatro" },
        ],
      },
      ctx,
    );
    assert.equal(fs.readFileSync(at("multi.txt"), "utf8"), "uno\r\ndos\r\ntres\r\nquatro\r\n");
  });
});
