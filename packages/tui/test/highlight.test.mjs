import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createTheme, diffHunks, diffView, glyphs, highlight, languageOf, parseUnified, stringWidth, stripAnsi } from "../dist/index.js";

/** A theme that writes tokens as tags, so expectations read as markup. */
const tags = {
  fg: (t, s) => `<${t.replace(/^syn/, "").toLowerCase()}>${s}</>`,
  bg: (t, s) => `[${t}]${s}[/]`,
  bold: (s) => `<b>${s}</b>`,
  italic: (s) => s,
  dim: (s) => s,
  underline: (s) => s,
  inverse: (s) => s,
};
const hl = (lang, ...lines) => highlight(lines, lang, tags);
const look = { theme: tags, glyphs: glyphs("unicode") };

describe("tui highlight", () => {
  test("fence tags and extensions map to a tokenizer; unknown ones stay plain", () => {
    for (const [tag, id] of [
      ["TypeScript", "ts"],
      ["tsx", "ts"],
      [".py", "py"],
      ["bash", "sh"],
      ["pwsh", "ps1"],
      ["yml", "yaml"],
      ["java", "c"],
      ["patch", "diff"],
    ])
      assert.equal(languageOf(tag), id, tag);
    assert.equal(languageOf("cobol"), undefined);
    assert.deepEqual(hl("cobol", "MOVE 1 TO X."), ["MOVE 1 TO X."]);
    assert.deepEqual(hl(undefined, "plain"), ["plain"]);
  });

  test("typescript: keywords, strings, numbers, comments, functions, types", () => {
    assert.deepEqual(hl("ts", 'const x: string = f("a\\"b", 0x1F) // note'), [
      '<keyword>const</> x: <type>string</> = <function>f</>(<string>"a\\"b"</>, <number>0x1F</>) <comment>// note</>',
    ]);
    assert.deepEqual(hl("ts", "class Foo extends Bar {}", "v2 = item2 + 3"), [
      "<keyword>class</> <type>Foo</> <keyword>extends</> <type>Bar</> {}",
      "v2 = item2 + <number>3</>",
    ]);
  });

  test("block comments and multi-line strings carry across lines", () => {
    assert.deepEqual(hl("ts", "a /* one", "two */ b", "`x", "y` + 1"), [
      "a <comment>/* one</>",
      "<comment>two */</> b",
      "<string>`x</>",
      "<string>y`</> + <number>1</>",
    ]);
    assert.deepEqual(hl("py", 's = """doc', 'more""" # c', "@app.get"), [
      's = <string>"""doc</>',
      '<string>more"""</> <comment># c</>',
      "<function>@app.get</>",
    ]);
  });

  test("shells, PowerShell, JSON, YAML, Rust, Go and diffs", () => {
    assert.deepEqual(hl("sh", "export P=$HOME/x#y # c"), ["<keyword>export</> P=<type>$HOME</>/x#y <comment># c</>"]);
    assert.deepEqual(hl("ps1", "Get-Item $env:TEMP -Force <# c #>", "IF ($x) {}"), [
      "<function>Get-Item</> <type>$env:TEMP</> -Force <comment><# c #></>",
      "<keyword>IF</> (<type>$x</>) {}",
    ]);
    assert.deepEqual(hl("json", '{"k": "v", "n": -1.5e3, "t": true}'), [
      '{<type>"k"</>: <string>"v"</>, <type>"n"</>: -<number>1.5e3</>, <type>"t"</>: <keyword>true</>}',
    ]);
    assert.deepEqual(hl("yaml", "- name: x # c", "  port: 80"), ["- <type>name</>: x <comment># c</>", "  <type>port</>: <number>80</>"]);
    assert.deepEqual(hl("rs", 'let s: String = format!("{}", 1u8);'), [
      '<keyword>let</> s: <type>String</> = <function>format</>!(<string>"{}"</>, <number>1u8</>);',
    ]);
    assert.deepEqual(hl("go", "func main() { x := `raw` }"), ["<keyword>func</> <function>main</>() { x := <string>`raw`</> }"]);
    assert.deepEqual(hl("diff", "--- a/x", "@@ -1 +1 @@", "-old", "+new", " same"), [
      "<b>--- a/x</b>",
      "<accent>@@ -1 +1 @@</>",
      "<diffdel>-old</>",
      "<diffadd>+new</>",
      " same",
    ]);
  });

  test("highlighting never changes the text or its width", () => {
    const theme = createTheme("dark", 3);
    const code = ['const s = "中文 😀"; // 注释', "def f(): return 'x'", "$a = @{ b = 1 }", "\\"];
    for (const lang of ["ts", "py", "ps1", "sh", "c", "json"])
      for (const [i, line] of highlight(code, lang, theme).entries()) {
        assert.equal(stripAnsi(line), code[i], lang);
        assert.equal(stringWidth(line), stringWidth(code[i]));
      }
  });

  test("very large blocks are left plain", () => {
    const big = Array.from({ length: 2001 }, () => "const x = 1;");
    assert.equal(highlight(big, "ts", tags)[0], "const x = 1;");
    assert.notEqual(highlight(big.slice(0, 2000), "ts", tags)[0], "const x = 1;");
  });
});

describe("tui diff", () => {
  const before = ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "end = 1;"].join("\n");
  const after = before.replace("c\n", "C\nC2\n").replace("end = 1;", "end = 2;");

  test("hunks keep 3 lines of context and number both sides", () => {
    const hunks = diffHunks(before, after, 3, 10, 10);
    assert.equal(hunks.length, 2);
    assert.deepEqual(
      hunks[0].map((r) => `${r.old ?? ""}:${r.new ?? ""}${r.op}${r.text}`),
      ["10:10 a", "11:11 b", "12:-c", ":12+C", ":13+C2", "13:14 d", "14:15 e", "15:16 f"],
    );
    assert.deepEqual(
      hunks[1].map((r) => `${r.old ?? ""}:${r.new ?? ""}${r.op}${r.text}`),
      ["18:19 i", "19:20 j", "20:21 k", "21:-end = 1;", ":22+end = 2;"],
    );
    assert.deepEqual(diffHunks("same\n", "same\n"), []);
  });

  test("rows: gutter, tints across the full width, changed words, hunk separator", () => {
    const rows = diffView(diffHunks(before, after, 1, 40, 40), 30, look);
    assert.equal(rows[0], "<muted>41 41 </>  b");
    assert.equal(
      rows[1],
      "[diffDelBg]<muted>42    </><diffdel>−</> [/][diffDelBg]c[/][diffDelBg]" + " ".repeat(21) + "[/]",
      "6 + 2 + 1 + 21 = 30 cells",
    );
    assert.equal(
      rows.find((r) => r.includes("…")),
      "<muted> …</>",
    );
    const del = rows.find((r) => r.includes("end = "));
    assert.ok(del.includes("[diffDelBg]end = [/][diffDelWordBg]1[/][diffDelBg];[/]"), del);
    assert.ok(rows.at(-1).includes("[diffAddWordBg]2[/]"));
    const theme = createTheme("dark", 3);
    for (const r of diffView(diffHunks(before, after), 30, { theme, glyphs: glyphs("unicode") })) assert.ok(stringWidth(r) <= 30, r);
  });

  test("text is made safe and cut to the width", () => {
    const rows = diffView(diffHunks("x\n", "\x1b]52;c;aGk=\x07" + "y".repeat(80) + "\n"), 30, look);
    assert.ok(!rows.join("").includes("\x1b"), "no escape from the text reaches the screen");
    assert.ok(rows.every((r) => stringWidth(r.replace(/<\/?\w*>|\[\/?\w*\]/g, "")) <= 30));
  });

  test("git diff output is parsed into numbered hunks per file", () => {
    const text = [
      "diff --git a/src/x.ts b/src/x.ts",
      "index 1..2 100644",
      "--- a/src/x.ts",
      "+++ b/src/x.ts",
      "@@ -5,2 +5,2 @@ fn",
      " keep",
      "-old",
      "+new",
      "@@ -20 +20,2 @@",
      " z",
      "+added",
    ].join("\n");
    const parsed = parseUnified(text);
    assert.deepEqual(
      parsed.map((h) => h.file),
      ["src/x.ts", "src/x.ts"],
    );
    assert.deepEqual(parsed[0].rows, [
      { op: " ", text: "keep", old: 5, new: 5 },
      { op: "-", text: "old", old: 6 },
      { op: "+", text: "new", new: 6 },
    ]);
    assert.deepEqual(parsed[1].rows.at(-1), { op: "+", text: "added", new: 21 });
  });
});
