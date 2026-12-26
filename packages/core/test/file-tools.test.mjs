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
  test("write keeps the CRLF of a file whose lines all end in it, and says so", async () => {
    for (const [old, content, now, kept] of [
      ["a\r\nb\r\n", "one\ntwo\n", "one\r\ntwo\r\n", true],
      ["\r\n", "\none", "\r\none", true],
      [BOM + "a\r\n", "one\n", BOM + "one\r\n", true],
      ["a\r\n", "one\r\ntwo\n", "one\r\ntwo\n", false], // sent with its own CRLF: as given
      ["a\r\nb\n", "one\n", "one\n", false], // the old file mixed them
      ["#!/bin/sh\r\na\r\n", "#!/bin/sh\na\n", "#!/bin/sh\na\n", false], // a script that CRLF keeps from starting
      ["\na\r\n", "one\n", "one\n", false],
      ["a\n", "one\n", "one\n", false],
      ["a", "one\n", "one\n", false],
    ]) {
      fs.writeFileSync(at("endings.txt"), old);
      const said = await write.run({ path: "endings.txt", content }, ctx);
      assert.equal(fs.readFileSync(at("endings.txt"), "utf8"), now, JSON.stringify(old));
      assert.equal(said.includes("CRLF line endings kept"), kept, said);
    }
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

  // Each row: the file, old_text, new_text, the file after the edit.
  const endings = [
    ["a snippet from the LF part", "a\r\nb\r\nc\nd\n", "c\nd", "C\nD", "a\r\nb\r\nC\nD\n"],
    ["a snippet from the CRLF part", "a\r\nb\r\nc\nd\n", "a\nb", "A\nB", "A\r\nB\r\nc\nd\n"],
    ["a snippet sent with CRLF", "a\r\nb\nc\n", "b\r\nc", "B\r\nC", "a\r\nB\nC\n"],
    ["a snippet across both", "a\r\nb\nc\r\n", "a\nb\nc", "A\nB\nC", "A\r\nB\nC\r\n"],
    ["a line added to an LF line", "a\r\nb\nc\r\n", "b", "b\nb2", "a\r\nb\nb2\nc\r\n"],
    ["a line added to a CRLF line", "a\nb\r\nc\n", "b", "b\nb2", "a\nb\r\nb2\r\nc\n"],
    ["a line added on top: the others keep theirs", "a\r\nb\nc\r\n", "a\nb\n", "new\na\nb\n", "new\r\na\r\nb\nc\r\n"],
    ["a line taken out: the others keep theirs", "a\r\nb\nc\r\nd\n", "a\nb\nc\n", "a\nc\n", "a\r\nc\r\nd\n"],
    ["a line added and a later one changed", "a\nb\r\nc\nd\n", "a\nb\nc\nd", "a\nX\nb\nc\nD", "a\nX\nb\r\nc\nD\n"],
    ["a line added on top and a later one changed", "a\r\nb\nc\n", "a\nb\nc", "new\na\nb\nC", "new\r\na\r\nb\nC\n"],
    ["the first line taken out and a later one changed", "a\r\nb\nc\nd\n", "a\nb\nc\nd", "b\nc\nD", "b\nc\nD\n"],
    ["a blank line added, LF after the snippet", "a\r\nx = 1\r\ny\n", "a\nx = 1\n", "a\n\nx = 2\n", "a\r\n\r\nx = 2\r\ny\n"],
    ["a blank line added, CRLF after the snippet", "a\nb\nc\r\n", "a\nb\n", "a\n\nB\n", "a\n\nB\nc\r\n"],
    ["a blank line added, and the last one joined on", "a\r\nb\nc\n", "a\n", "a\n\n>", "a\r\n\r\n>b\nc\n"],
    ["a snippet deleted", "a\r\nb\nc\r\n", "b\n", "", "a\r\nc\r\n"],
    ["a BOM and a CR before a CRLF stay", "\uFEFFa\r\r\nb\n", "b", "b\nc", "\uFEFFa\r\r\nb\nc\n"],
    ["a snippet that starts at a line's end", "a\r\nb\nc", "\nb", "\nB", "a\r\nB\nc"],
    ["the last line, which has no ending", "a\r\nb\nc", "c", "c\nd", "a\r\nb\nc\nd"],
    ["CRLF text put into an LF file", "a\nb\n", "b", "b\r\nc", "a\nb\nc\n"],
    ["a file with no line ending takes the text as given", "a", "a", "a\r\nb", "a\r\nb"],
    ["a lone CR is not a line ending", "a\rb\r\nc\n", "a\rb", "a\rB", "a\rB\r\nc\n"],
  ];
  for (const [name, before, old_text, new_text, after] of endings) {
    test(`mixed line endings: ${name}`, async () => {
      fs.writeFileSync(at("mixed.txt"), before);
      await edit.run({ path: "mixed.txt", edits: [{ old_text, new_text }] }, ctx);
      assert.equal(fs.readFileSync(at("mixed.txt"), "utf8"), after);
    });
  }

  test("mixed line endings: several edits, two of them side by side", async () => {
    fs.writeFileSync(at("mixed.txt"), "a\r\nb\nc\r\nd\n");
    const edits = [
      { old_text: "d", new_text: "d\ne" },
      { old_text: "b\n", new_text: "b\nB\n" },
      { old_text: "a\n", new_text: "a\nA\n" },
    ];
    await edit.run({ path: "mixed.txt", edits }, ctx);
    assert.equal(fs.readFileSync(at("mixed.txt"), "utf8"), "a\r\nA\r\nb\nB\nc\r\nd\ne\n");
  });

  test("an edit that would only change line endings says so instead of reporting a replacement", async () => {
    fs.writeFileSync(at("lf.txt"), "a\nb\n");
    const edits = [{ old_text: "\n", new_text: "\r\n", replace_all: true }];
    await assert.rejects(edit.run({ path: "lf.txt", edits }, ctx), /Nothing would change in lf\.txt: edit keeps each line's ending/);
    await edit.run({ path: "lf.txt", edits: [{ old_text: "a", new_text: "a" }] }, ctx);
  });

  test("replace_all in one very long line takes time in proportion to it", { timeout: 20_000 }, async () => {
    for (const end of ["", "\r\n"]) {
      fs.writeFileSync(at("min.js"), "a\n" + "var foo=1;".repeat(200_000) + end);
      await edit.run({ path: "min.js", edits: [{ old_text: "foo", new_text: "f\no", replace_all: true }] }, ctx);
      const eol = end || "\n";
      assert.equal(fs.readFileSync(at("min.js"), "utf8"), "a\n" + `var f${eol}o=1;`.repeat(200_000) + end);
    }
  });

  test("mixed line endings: a snippet too large to compare line by line goes by position", async () => {
    const lines = (word, end = () => "") => Array.from({ length: 20_000 }, (_, i) => `${word} ${i}${end(i)}`);
    const mixed = (word) => lines(word, (i) => (i % 3 ? "\n" : "\r\n")).join("");
    fs.writeFileSync(at("big.txt"), `top\r\n${mixed("old")}end\n`);
    const edits = [{ old_text: `top\n${lines("old").join("\n")}\nend`, new_text: `top\n${lines("new").join("\n")}\nend` }];
    // The size of the table it compares lines with: 400 million cells without the limit.
    const Real = globalThis.Uint32Array;
    let cells = 0;
    globalThis.Uint32Array = class extends Real {
      constructor(n) {
        super(n);
        cells = Math.max(cells, n);
      }
    };
    try {
      await edit.run({ path: "big.txt", edits }, ctx);
    } finally {
      globalThis.Uint32Array = Real;
    }
    assert.ok(cells > 0 && cells <= 4_100_000, String(cells));
    assert.equal(fs.readFileSync(at("big.txt"), "utf8"), `top\r\n${mixed("new")}end\n`);
  });

  test("mixed line endings: replace_all finds both, and each place keeps its own", async () => {
    fs.writeFileSync(at("mixed.txt"), "x\r\ny\r\nx\ny\n");
    const run = (o) => edit.run({ path: "mixed.txt", edits: [{ old_text: "x\ny", new_text: "1\n2\n3", ...o }] }, ctx);
    await assert.rejects(run({}), /occurs 2 times/);
    assert.equal(await run({ replace_all: true }), "Edited mixed.txt (2 replacements).");
    assert.equal(fs.readFileSync(at("mixed.txt"), "utf8"), "1\r\n2\r\n3\r\n1\n2\n3\n");
  });
});
