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
  test("the card everywhere it fits, else one line; the portrait only when asked for", () => {
    assert.deepEqual(b.chooseLayout(200, 80), { kind: "card" }, "a tall window gets the card too");
    assert.deepEqual(b.chooseLayout(120, 52), { kind: "card" });
    assert.deepEqual(b.chooseLayout(110, 52, "full"), { kind: "full" });
    assert.deepEqual(b.chooseLayout(109, 60, "full"), { kind: "card" }, "too narrow for the portrait");
    assert.deepEqual(b.chooseLayout(80, 24), { kind: "card" });
    assert.deepEqual(b.chooseLayout(60, 16), { kind: "card" });
    assert.deepEqual(b.chooseLayout(120, 15), { kind: "line" });
    assert.deepEqual(b.chooseLayout(59, 40), { kind: "line" });
    assert.deepEqual(b.chooseLayout(120, 30, "full"), { kind: "full" });
    assert.deepEqual(b.chooseLayout(200, 60, "off"), { kind: "line" });
    assert.deepEqual(b.chooseLayout(200, 60, "small"), { kind: "line" });
  });

  test("the art is printable ASCII without trailing blanks", () => {
    const full = b.portrait({ kind: "full" });
    assert.equal(full.length, 45);
    assert.ok(full.every((l) => /^[\x20-\x7e]*$/.test(l) && l.length <= 67 && !l.endsWith(" ")));
    assert.deepEqual(b.portrait({ kind: "line" }), []);
    assert.equal(b.WORDMARK.length, 3);
    assert.ok(b.WORDMARK.every((l) => /^[ █▀▄]*$/.test(l) && !l.endsWith(" ") && l.length <= 26));
  });

  test("nothing wraps; the shorter of art and info is centred against the other", () => {
    for (const [cols, rows] of [
      [120, 52],
      [110, 52],
      [120, 30],
      [80, 24],
      [70, 24],
      [60, 20],
      [59, 20],
    ]) {
      const lines = b.bannerLines(info, screen(cols, rows), plain);
      assert.ok(
        lines.every((l) => [...l].length < cols && !l.endsWith(" ")),
        `${cols}x${rows}`,
      );
    }
    // Full portrait: the info is centred against its 45 rows.
    const full = b.bannerLines(info, screen(120, 52, { setting: "full" }), plain);
    assert.equal(full.length, 45);
    const at = full.findIndex((l) => l.includes("Pure Agent"));
    assert.equal(at, Math.floor((45 - info.length) / 2));
    assert.equal(full[at].indexOf("Pure Agent"), 67 + 3);
  });

  test("the card: a box, the wordmark with the info beside it, tips and recent sessions", () => {
    const extras = {
      tips: "/model switch model · ? shortcuts",
      recent: [
        { title: "查一下内存", when: "2h ago" },
        { title: "fix the test", when: "1d ago" },
      ],
    };
    const card = b.bannerLines(info, screen(80, 24), plain, extras);
    const width = (l) => [...l].reduce((n, ch) => n + (/[\u4e00-\u9fff]/.test(ch) ? 2 : 1), 0);
    assert.ok(
      card.every((l) => width(l) === 79),
      card.join("\n"),
    );
    assert.match(card[0], /^╭─+╮$/);
    assert.match(card.at(-1), /^╰─+╯$/);
    assert.equal(card[2], "│  " + b.WORDMARK[0].padEnd(30) + "Pure Agent · the real pure agent".padEnd(73 - 30) + "  │");
    assert.ok(
      card.some((l) => /│ {2}██▄▄▀.* claude-opus-5-5 · effort high +│/.test(l)),
      "labels are left out in the card",
    );
    assert.ok(card.some((l) => /C:\/Users\/someone\/.*….*\/pure-agent/.test(l)));
    assert.ok(card.some((l) => /│ {2}Tips {4}\/model switch model · \? shortcuts +│/.test(l)));
    assert.ok(card.some((l) => /│ {2}Recent {2}查一下内存 · 2h ago +│/.test(l)));
    assert.ok(card.some((l) => /│ {10}fix the test · 1d ago +│/.test(l)));
    // Narrow: the info goes under the wordmark.
    const narrow = b.bannerLines(info, screen(60, 20), plain);
    assert.equal(narrow[2], "│  " + b.WORDMARK[0].padEnd(53) + "  │");
    assert.ok(narrow.some((l) => /^│ {2}Pure Agent · the real pure agent +│$/.test(l)));
    // Coloured: the wordmark gains a shadow; the info and the box stay where they were.
    const coloured = b.bannerLines(info, screen(80, 24, { color: "truecolor" }), plain, extras).map(strip);
    assert.ok(coloured.every((l) => width(l) === 79));
    assert.deepEqual(
      coloured.map((l) => l.slice(33)),
      card.map((l) => l.slice(33)),
    );
  });

  test("the wordmark is lifted by a soft shadow one half block down and one column right", () => {
    const rows = b.markRows("dark", "truecolor");
    assert.equal(rows.length, 4);
    assert.deepEqual(
      rows.map((r) => r.shown),
      [25, 24, 26, 27],
    );
    const ink = "\x1b[38;2;236;234;228m";
    const shade = "\x1b[38;2;75;74;72m";
    assert.ok(rows[0].painted.startsWith(ink + "██"), "the face in one ink");
    assert.ok(rows[3].painted.includes(shade + "▀▀"), "the shadow under the last row");
    assert.ok(rows[3].painted.endsWith("\x1b[38;2;65;54;29m▀\x1b[39m"), "the full stop's shadow fades from gold");
    assert.match(rows[2].painted, /\x1b\[38;2;201;161;74m▄/, "a gold full stop");
    // Light terminals: dark ink, a light shadow; 256 colours: the nearest; no colour: the plain glyph rows.
    assert.ok(b.markRows("light", "truecolor")[0].painted.startsWith("\x1b[38;2;20;20;20m██"));
    assert.ok(b.markRows("light", "256").every((r) => !r.painted.includes(";2;")));
    assert.deepEqual(
      b.markRows("dark", "none").map((r) => r.painted),
      b.WORDMARK,
    );
    // Other schemes: their own ink, faded the same way.
    assert.ok(!b.markRows("dark", "truecolor", "dracula")[0].painted.startsWith(ink));
  });

  test("the card fills the window; wide, tips and recent sessions get their own pane", () => {
    const short = [
      { text: "Pure Code", note: "v0.1.0", tone: "title" },
      { text: "gpt-6.2-sol", note: "· openai · effort high" },
    ];
    const extras = { tips: "/model switch model · ? shortcuts", recent: [{ title: "fix the test", when: "1d ago" }] };
    const card = b.bannerLines(short, screen(160, 40), plain, extras);
    assert.ok(
      card.every((l) => [...l].length === 159),
      card.join("\n"),
    );
    const left = 26 + 4 + 34; // the wordmark, the gap, the widest info line
    assert.equal(
      card[2],
      "│  " + b.WORDMARK[0].padEnd(30) + "Pure Code v0.1.0".padEnd(left - 30) + "   │   " + "Tips".padEnd(153 - left - 7) + "  │",
    );
    assert.match(card[3], / {3}│ {3}\/model switch model +│$/);
    assert.match(card[4], / {3}│ {3}\? shortcuts +│$/);
    assert.match(card[6], / {3}│ {3}Recent +│$/);
    assert.match(card[7], / {3}│ {3}fix the test · 1d ago +│$/);
    // Too narrow for the info uncut beside a pane: one pane, still the window's width.
    const one = b.bannerLines(short, screen(90, 40), plain, extras);
    assert.ok(one.every((l) => [...l].length === 89));
    assert.ok(one.some((l) => /│ {2}Tips {4}\/model switch model · \? shortcuts +│/.test(l)));
  });

  test("small windows get one header line, plus warnings", () => {
    const lines = b.bannerLines(info, screen(59, 20), plain);
    assert.equal(lines[0], "Pure Agent · claude-opus-5-5 · C:/Users/some…er/pure-agent");
    assert.deepEqual(lines.slice(1), ["no credentials found — to fix, either:"]);
  });

  test("shading: three greys by density, for dark and light, or none", () => {
    assert.equal(b.shade("@=.", "dark", "none"), "@=.");
    assert.equal(b.shade("@@ =.", "dark", "truecolor"), "\x1b[38;2;208;208;208m@@ \x1b[38;2;138;138;138m=\x1b[38;2;78;78;78m.\x1b[39m");
    assert.equal(b.shade("@", "light", "truecolor"), "\x1b[38;2;48;48;48m@\x1b[39m");
    assert.equal(b.shade("@", "dark", "256"), "\x1b[38;5;252m@\x1b[39m");
    for (const size of [
      [120, 30],
      [120, 52],
    ]) {
      // The same text under the escapes, past the wordmark (which gains a shadow in colour).
      const past = (l) => l.slice(33);
      const coloured = b.bannerLines(info, screen(...size, { color: "truecolor" }), plain);
      assert.deepEqual(coloured.map(strip).map(past), b.bannerLines(info, screen(...size), plain).map(past));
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
      windowsHide: true,
      input: "",
      encoding: "utf8",
      env: { ...process.env, ANTHROPIC_API_KEY: "x", ANTHROPIC_BASE_URL: "", NO_COLOR: "1" },
      timeout: 20000,
    });
    assert.match(r.stdout, /^Pure Code v\d+\.\d+\.\d+\n/);
    assert.doesNotMatch(r.stdout, /@@@/);
  });

  test("pure --banner prints the full portrait and exits", () => {
    const r = spawnSync(process.execPath, [path.join(root, "packages/code/dist/main.js"), "--banner"], {
      windowsHide: true,
      encoding: "utf8",
      timeout: 20000,
    });
    assert.equal(r.status, 0);
    assert.equal(
      r.stdout,
      fs
        .readFileSync(path.join(root, "packages/code/assets/banner.txt"), "utf8")
        .replace(/\r/g, "")
        .split("\n")
        .map((l) => l.trimEnd())
        .join("\n")
        .replace(/\n*$/, "\n"),
    );
  });
});
