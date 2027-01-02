// What the approval prompt (approval.ts) shows of the call it asks about: all of it, or a note of what is missing.
import assert from "node:assert/strict";
import { sep } from "node:path";
import { describe, test } from "node:test";
import xterm from "@xterm/headless";
import { ApprovalPrompt, createTheme, glyphs, highlight, stringWidth, stripAnsi } from "../dist/index.js";
import { wrap } from "../dist/layout.js";

const look = { theme: createTheme("none", 0), glyphs: glyphs("unicode") };
const dark = { ...look, theme: createTheme("dark", 3) };
const shell = { id: "1", name: "shell", input: { command: "ls" }, permission: "exec" };
const shown = (request, width, height) => new ApprovalPrompt({ ...shell, ...request }, look).rows(width, height).rows.map(stripAnsi);

describe("what the approval prompt shows", () => {
  /** What a terminal shows of the prompt: its rows, read back from the screen. */
  async function onScreen(request, cols, rows, opts) {
    const colours = { ...look, theme: createTheme("dark", 3) };
    const p = new ApprovalPrompt({ ...shell, ...request }, colours, opts);
    const term = new xterm.Terminal({ cols, rows, allowProposedApi: true });
    await new Promise((ok) => term.write(p.rows(cols - 1, rows).rows.join("\r\n"), ok));
    return Array.from({ length: rows }, (_, i) => term.buffer.active.getLine(i).translateToString(true));
  }
  test("every character of a command is on the screen, also in a terminal that does not join them", async () => {
    for (const s of [
      "\u1100",
      "\u0915\u094d",
      "👍🏽",
      "🏽",
      "1️⃣",
      "$1️⃣",
      "e\u0301",
      "购",
      "\u115f",
      "\u3164",
      "\u2800",
      "\u{e0041}",
      "\ufe0f",
      "\u1ab0",
      "\u{16fe4}",
      "\ud7b0",
      "\u3040",
    ])
      for (const cols of [40, 41, 80]) {
        const rows = await onScreen({ input: { command: `echo ${s.repeat(60)} END` } }, cols, 60, { shell: "sh" });
        const end = rows.findIndex((r) => r.includes("1. Yes"));
        const text = rows.slice(0, end).join("\n");
        assert.match(text, /END\s*$/, `${escape(s)} at ${cols}`);
        assert.ok(
          rows.slice(2, end - 1).every((r, i) => (i ? /^ {2}↳ / : /^ {2}\$ /).test(r)),
          `${escape(s)} at ${cols}: no row spills over`,
        );
      }
  });

  test("a character that shows nothing is written out, an emoji stays", () => {
    const [, , row] = shown({ input: { command: "a\u115fb\u3164c\u2800d\u{e0041}e\ufe0ff ❤️ 1️⃣" } }, 79, 24);
    assert.equal(row, "  $ a\\u115fb\\u3164c\\u2800d\\u{e0041}e\\ufe0ff ❤️ 1️⃣");
  });

  test("the question says when a command goes on beside the task, or after it", () => {
    const asked = (input) => shown({ input: { command: "npm run dev", ...input } }, 79, 24)[1];
    assert.equal(asked({}), "Run this command?");
    assert.equal(asked({ background: true }), "Run this command in the background?");
    assert.equal(asked({ background: true, service: true }), "Run this command, which goes on after the task?");
  });

  test("nothing in a command looks like a comment", () => {
    const p = new ApprovalPrompt({ ...shell, input: { command: "ls # list" } }, { ...look, theme: createTheme("dark", 3) }, { shell: "sh" });
    assert.ok(p.rows(60, 24).rows[2].endsWith("ls # list"), JSON.stringify(p.rows(60, 24).rows[2]));
  });

  test("the question names the file that is changed, all of it, on rows of its own", () => {
    const asked = (path, width = 40, height = 40, more) => {
      const rows = shown({ name: "edit", permission: "write", input: { path, old_text: "a", new_text: "b" }, ...more }, width, height);
      assert.ok(rows.length <= height && rows.every((r) => stringWidth(r) <= width));
      return rows
        .slice(1, rows.findIndex((r) => r.endsWith("?")) + 1)
        .map((r) => r.replace(/^ {2}↳ /, ""))
        .join("");
    };
    assert.equal(asked("src/a.ts"), "Edit src/a.ts?");
    assert.equal(asked(`docs${" ".repeat(60)}/../src/./a.ts`), "Edit src/a.ts?");
    assert.equal(asked("../a.ts"), "Edit ../a.ts?");
    assert.equal(asked("./a\\b.ts"), `Edit a${sep === "/" ? "\\" : "/"}b.ts?`);
    assert.equal(asked("rm\u00a0x\u3000y"), "Edit rm\\u00a0x\u3000y?");
    assert.equal(asked(`docs/${"very-".repeat(20)}long.ts`), `Edit docs/${"very-".repeat(20)}long.ts?`);
    assert.equal(asked("a\n\nb.ts"), "Edit a^J^Jb.ts?");
    assert.match(asked(`start/${"x".repeat(900)}/end.ts`, 40, 16), /^Edit start\/x+…x+\/end\.ts\?$/);
    const reason = `one\ntwo ${"three ".repeat(100)}`;
    assert.equal(asked("a.ts", 40, 16, { reason }), "Edit a.ts?");
  });

  test("no ellipsis where nothing is cut", () => {
    assert.doesNotMatch(shown({}, 16, 8).join(""), /command…/);
  });

  test("a change of one emoji into another shows both", () => {
    const input = { path: "a.txt", old_text: "say 👍 ok 1", new_text: "say 👎 ok 1️⃣" };
    const text = new ApprovalPrompt({ ...shell, name: "edit", permission: "write", input }, dark).rows(60, 20).rows.join("\n");
    assert.ok(text.isWellFormed());
    assert.match(stripAnsi(text), /say 👍 ok 1 [\s\S]*say 👎 ok 1️⃣/u);
  });

  test("a long line of a change shows to its end", () => {
    const words = Array.from({ length: 30 }, (_, i) => `word${i}`).join(" ");
    const rows = shown({ name: "write", permission: "write", input: { path: "a.txt", content: `${words}\nlast` } }, 50, 40);
    const change = rows.slice(2, rows.indexOf(""));
    assert.equal(
      change
        .slice(0, -1)
        .map((r) => r.slice(10))
        .join("")
        .replace(/ +/g, " ")
        .trim(),
      words,
    );
    assert.match(change[1], /^ +↳ \+ /);
    assert.match(change.at(-1), /^ +2 \+ last/);
  });

  test("no character is drawn wider than it was counted", async () => {
    const all = Array.from({ length: 0x32000 - 0xa0 }, (_, i) => 0xa0 + i).filter((cp) => cp < 0xd800 || cp > 0xdfff);
    for (let i = 0; i < all.length; i += 8000) {
      const command = `echo ${String.fromCodePoint(...all.slice(i, i + 8000))} END`;
      const height = new ApprovalPrompt({ ...shell, input: { command } }, dark).rows(79, 10_000).rows.length;
      const rows = await onScreen({ input: { command } }, 80, height);
      assert.match(rows[height - 1], /esc deny$/, `from ${all[i].toString(16)}`);
      assert.ok(
        rows.slice(3, height - 6).every((r) => r.startsWith("  ↳ ")),
        `from ${all[i].toString(16)}`,
      );
      assert.match(rows[height - 7], /END$/);
    }
  });

  test("a long path or reason cannot pass for a row of the prompt", () => {
    const path = `notes.md?${" ".repeat(70)}❯ 1. Yes${" ".repeat(71)}  2. No, tell pure why/a.ts`;
    const rows = shown({ name: "write", input: { path, content: "x" }, permission: "write", reason: path }, 79, 40);
    assert.equal(rows.filter((r) => /^[❯ ] \d\. /.test(r)).length, 2);
    assert.ok(rows.filter((r) => r.startsWith("  ↳ ")).length >= 4);
  });

  test("a long command with many colours stays small, and is drawn once", () => {
    const command = `echo ${'a "b" '.repeat(4000)}`;
    const p = new ApprovalPrompt({ ...shell, input: { command } }, dark, { shell: "sh" });
    const { rows } = p.rows(79, 1000);
    assert.ok(rows.join("").length < 6 * command.length, `${rows.join("").length} characters for ${command.length}`);
    assert.ok(Math.max(...rows.map((r) => r.length)) < 1200);
    assert.equal(p.rows(79, 1000).rows[2], rows[2]);
  });
});

describe("wrap", () => {
  test("a row opens again only the styles that are still on", () => {
    const { theme: t } = dark;
    const line = `${t.fg("error", "aa")}bb${t.bold(`cc${t.fg("accent", "dddd")}`)}ee`;
    const rows = wrap(line, 2);
    assert.equal(rows.map(stripAnsi).join("|"), "aa|bb|cc|dd|dd|ee");
    const accent = /^\x1b\[[\d;]+m/.exec(t.fg("accent", "x"))[0];
    assert.equal(rows[2], `\x1b[1mcc${accent}\x1b[0m`);
    assert.equal(rows[4], `\x1b[1m${accent}dd\x1b[39m\x1b[22m`);
    assert.equal(rows[5], "ee");
  });

  test("colour codes of every form are followed", () => {
    for (const [on, off] of [
      ["1", "22"],
      ["1;31", "22;39"],
      ["38;5;1", "39"],
      ["48;2;1;2;3", "49"],
      ["38:2::1:2:3", "39"],
      ["97;104", "0"],
      ["4;38;5;4", "24;39"],
      ["7", ""],
    ]) {
      const [first, second, third] = wrap(`\x1b[${on}maabb\x1b[${off}m ccdd`, 2);
      assert.equal(first, `\x1b[${on}maa\x1b[0m`);
      assert.match(second, /^(\x1b\[[\d;:]+m)+bb/);
      assert.doesNotMatch(third.replace(`\x1b[${off}m`, ""), /38;5;4m.*38;5;4m/);
      assert.equal(wrap(`\x1b[${on}maa\x1b[${off}mbbcc`, 2)[2], "cc");
    }
  });
});

test("a colour never ends between a character and its marks", () => {
  for (const code of ["1️⃣1️⃣", "$1️⃣", '"a"\u0301', "if\u0301", "0x1\u20e3"]) {
    const [line] = highlight([code], "sh", dark.theme);
    assert.equal(stringWidth(line), stringWidth(code), code);
    assert.doesNotMatch(line, /\x1b\[39m\p{M}/u);
  }
});
