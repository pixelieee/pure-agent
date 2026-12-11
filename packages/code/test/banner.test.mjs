import { describe, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Children read settings from PURE_HOME: an empty one keeps the user's own config out of the tests.
process.env.PURE_HOME = (await import("node:fs")).mkdtempSync((await import("node:path")).join((await import("node:os")).tmpdir(), "pure-home-"));

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const b = await import("file:///" + path.join(root, "packages/code/dist/modes/interactive/banner.js"));
const plain = { bold: (s) => s, gray: (s) => s, yellow: (s) => s };
const info = [
  { text: "Pure Agent", note: "· the real pure agent", tone: "title" },
  { text: "" },
  { label: "model", text: "claude-opus-5-5", note: "· effort high" },
  { label: "cwd", text: "C:/Users/someone/projects/a-rather-long-folder-name/and-a-subfolder/pure-agent", elide: "middle" },
  { label: "tools", text: "read, write, edit, shell" },
  { text: "no credentials found — to fix, either:", tone: "warn" },
];
const screen = (columns, rows, more = {}) => ({ columns, rows, theme: "dark", color: "none", ...more });
const strip = (s) => s.replace(/\x1b\[[\d;]*m/g, "");

describe("start screen", () => {
  test("the layout follows the window: full portrait, wordmark, or one line", () => {
    assert.deepEqual(b.chooseLayout(120, 52), { kind: "full" });
    assert.deepEqual(b.chooseLayout(110, 52), { kind: "full" });
    assert.deepEqual(b.chooseLayout(109, 60), { kind: "mark" }, "too narrow for the portrait");
    assert.deepEqual(b.chooseLayout(120, 51), { kind: "mark" });
    assert.deepEqual(b.chooseLayout(120, 30), { kind: "mark" });
    assert.deepEqual(b.chooseLayout(70, 24), { kind: "mark" });
    assert.deepEqual(b.chooseLayout(120, 23), { kind: "line" });
    assert.deepEqual(b.chooseLayout(69, 40), { kind: "line" });
    assert.deepEqual(b.chooseLayout(120, 30, "full"), { kind: "full" });
    assert.deepEqual(b.chooseLayout(200, 60, "off"), { kind: "line" });
    assert.deepEqual(b.chooseLayout(200, 60, "small"), { kind: "line" });
  });

  test("the art is printable ASCII without trailing blanks", () => {
    const full = b.portrait({ kind: "full" });
    assert.equal(full.length, 45);
    assert.ok(full.every((l) => /^[\x20-\x7e]*$/.test(l) && l.length <= 67 && !l.endsWith(" ")));
    assert.deepEqual(b.portrait({ kind: "mark" }), b.WORDMARK);
    assert.ok(b.WORDMARK.every((l) => /^[ .#]*$/.test(l) && !l.endsWith(" ")));
    assert.deepEqual(b.portrait({ kind: "line" }), []);
  });

  test("nothing wraps; the shorter of art and info is centred against the other", () => {
    for (const [cols, rows] of [[120, 52], [110, 52], [120, 30], [80, 24], [70, 24], [60, 20]]) {
      const lines = b.bannerLines(info, screen(cols, rows), plain);
      assert.ok(lines.every((l) => [...l].length < cols && !l.endsWith(" ")), `${cols}x${rows}`);
    }
    // Full portrait: the info is centred against its 45 rows.
    const full = b.bannerLines(info, screen(120, 52), plain);
    assert.equal(full.length, 45);
    const at = full.findIndex((l) => l.includes("Pure Agent"));
    assert.equal(at, Math.floor((45 - info.length) / 2));
    assert.equal(full[at].indexOf("Pure Agent"), 67 + 3);
    // Wordmark: shorter than the info, so it is the one centred.
    const mark = b.bannerLines(info, screen(80, 24), plain);
    assert.equal(mark.length, Math.max(info.length, b.WORDMARK.length));
    assert.ok(mark[0].startsWith(b.WORDMARK[0]) && mark[0].endsWith("Pure Agent · the real pure agent"));
    assert.match(mark.find((l) => l.includes("cwd")), /cwd   C:\/Users\/someone\/.*….*\/pure-agent$/);
  });

  test("small windows get one header line, plus warnings", () => {
    const lines = b.bannerLines(info, screen(60, 20), plain);
    assert.equal(lines[0], "Pure Agent · claude-opus-5-5 · C:/Users/someo…er/pure-agent");
    assert.deepEqual(lines.slice(1), ["no credentials found — to fix, either:"]);
  });

  test("shading: three greys by density, for dark and light, or none", () => {
    assert.equal(b.shade("@=.", "dark", "none"), "@=.");
    assert.equal(b.shade("@@ =.", "dark", "truecolor"), "\x1b[38;2;208;208;208m@@ \x1b[38;2;138;138;138m=\x1b[38;2;78;78;78m.\x1b[39m");
    assert.equal(b.shade("@", "light", "truecolor"), "\x1b[38;2;48;48;48m@\x1b[39m");
    assert.equal(b.shade("@", "dark", "256"), "\x1b[38;5;252m@\x1b[39m");
    for (const size of [[120, 30], [120, 52]]) {
      const coloured = b.bannerLines(info, screen(...size, { color: "truecolor" }), plain);
      assert.deepEqual(coloured.map(strip), b.bannerLines(info, screen(...size), plain));
    }
  });

  test("elide keeps both ends of a path and counts wide characters", () => {
    assert.equal(b.elide("abcdefghij", 10), "abcdefghij");
    assert.equal(b.elide("abcdefghij", 7), "abcdef…");
    assert.equal(b.elide("C:/one/two/three/four", 13, "middle"), "C:/one…e/four");
    assert.equal(b.elide("项目/代码/文件", 9, "middle"), "项目…文件");
  });

  test("piped input or output prints only the info, never the portrait", () => {
    const r = spawnSync(process.execPath, [path.join(root, "packages/code/dist/main.js"), "-C", root], {
      input: "",
      encoding: "utf8",
      env: { ...process.env, ANTHROPIC_API_KEY: "x", ANTHROPIC_BASE_URL: "", NO_COLOR: "1" },
      timeout: 20000,
    });
    assert.match(r.stdout, /^Pure Agent · the real pure agent\n/);
    assert.doesNotMatch(r.stdout, /@@@/);
  });

  test("pure --banner prints the full portrait and exits", () => {
    const r = spawnSync(process.execPath, [path.join(root, "packages/code/dist/main.js"), "--banner"], { encoding: "utf8", timeout: 20000 });
    assert.equal(r.status, 0);
    assert.equal(r.stdout, fs.readFileSync(path.join(root, "packages/code/assets/banner.txt"), "utf8").replace(/\r/g, "").split("\n").map((l) => l.trimEnd()).join("\n").replace(/\n*$/, "\n"));
  });
});
