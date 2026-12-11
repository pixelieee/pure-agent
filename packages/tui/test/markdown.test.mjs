import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assistantText, createTheme, glyphs, markdown, MarkdownStream, stringWidth, stripAnsi } from "../dist/index.js";

/** A theme that writes styles as tags, so expectations read as markup. */
const tags = {
  fg: (t, s) => `<${t}>${s}</>`,
  bg: (t, s) => `[${t}]${s}[/]`,
  bold: (s) => `<b>${s}</b>`,
  italic: (s) => `<i>${s}</i>`,
  underline: (s) => `<u>${s}</u>`,
  dim: (s) => s,
  inverse: (s) => s,
};
const look = { theme: tags, glyphs: glyphs("unicode") };
const md = (text, width = 60) => markdown(text, width, look);
const real = { theme: createTheme("dark", 3), glyphs: glyphs("unicode") };
const plain = { theme: createTheme("none", 0), glyphs: glyphs("unicode") };

const SAMPLE = `# Parser fix

The **parser** now handles *nested* lists, \`inline code\` and [docs](https://example.com/x).
中文段落也会按宽度正确换行，不会把一个字切成两半。

## Steps
1. Read the file
2. Run \`npm test\`
   - a nested item whose long text wraps under its own words, not under the bullet

> Quoted *advice*.

| Name | Cells | Notes |
|:-----|------:|:-----:|
| 中文 | 2 | wide |
| ascii | 1 | \`x\` |

\`\`\`py
def f():
    """doc
    string"""
\`\`\`

\`\`\`diff
@@ -3,2 +3,2 @@
 keep
-old
+new
\`\`\`

---
Done.
`;

describe("tui markdown", () => {
  test("headings, emphasis, inline code, links", () => {
    assert.deepEqual(md("# Title\n## Sub ##\nThe **bold**, *it*, _it_, `co*de`, ~~gone~~ and snake_case_name."), [
      "<b><accent>Title</></b>",
      "",
      "<b><accent>Sub</></b>",
      "The <b>bold</b>, <i>it</i>, <i>it</i>, <accent>co*de</>, <muted>gone</> and snake_case_name.",
    ]);
    assert.deepEqual(
      md("Intro\n### Small `x`\ntext"),
      ["Intro", "", "<b>Small </b><b><accent>x</></b>", "text"],
      "a blank row above every heading; h3 and below bold only",
    );
    assert.deepEqual(md("See [the docs](https://x.dev/a) or <https://y.dev> or https://z.dev/p. \\*not em\\*"), [
      "See <u><accent>the docs</></u><muted> (https://x.dev/a)</> or <u><accent>https://y.dev</></u> or",
      "<u><accent>https://z.dev/p</></u>. *not em*",
    ]);
    assert.deepEqual(md("[https://x.dev](https://x.dev)"), ["<u><accent>https://x.dev</></u>"], "no repeated url");
  });

  test("lists nest and wrap under their own text; quotes get a bar", () => {
    assert.deepEqual(md("- one\n  - two words here\n3. three\n> said *this*", 16), [
      "<muted>•</> one",
      "  <muted>◦</> two words",
      "    here",
      "<muted>3.</> three",
      "<muted>│</> <i>said this</i>",
    ]);
  });

  test("blank lines: one between blocks, none at the start or end", () => {
    assert.deepEqual(md("\n\n\nfirst\n\n\n\nsecond\n\n"), ["first", "", "second"]);
  });

  test("tables sit in a muted box, align columns, bold the header and shrink to fit", () => {
    const rows = markdown("| a | Long header |\n|--:|:--|\n| 1 | 中文 |\n| 22 | x |", 60, real);
    assert.deepEqual(rows.map(stripAnsi), [
      "╭─────┬─────────────╮",
      "│   a │ Long header │",
      "├─────┼─────────────┤",
      "│   1 │ 中文        │",
      "│  22 │ x           │",
      "╰─────┴─────────────╯",
    ]);
    assert.match(rows[0], /^\x1b\[38;2;138;138;138m╭/, "muted rules");
    assert.match(rows[1], /\x1b\[1m {2}a\x1b\[22m/, "bold header");
    const ascii = markdown("| a | b |\n|---|---|\n| 1 | 2 |", 30, { theme: createTheme("none", 0), glyphs: glyphs("ascii") }).map(stripAnsi);
    assert.deepEqual(ascii, ["+-----+-----+", "| a   | b   |", "+-----+-----+", "| 1   | 2   |", "+-----+-----+"]);
    const narrow = markdown("| col | text |\n|---|---|\n| 1 | " + "word ".repeat(20) + "|", 20, real).map(stripAnsi);
    assert.ok(
      narrow.every((r) => stringWidth(r) <= 20),
      narrow.join("\n"),
    );
    assert.ok(narrow[3].endsWith("… │"), narrow[3]);
    assert.deepEqual(md("| not | a table |\nnext"), ["| not | a table |", "next"], "no separator row: plain text");
  });

  test("fenced code: a muted language label, then highlighted code indented 2; diff fences use the diff renderer", () => {
    assert.deepEqual(md("```js\nlet a = 1;\n```"), ["<muted>js</>", "  <synKeyword>let</> a = <synNumber>1</>;"]);
    assert.deepEqual(md("~~~\nplain *text*\n~~~"), ["  plain *text*"], "no language, no label");
    const diff = markdown("```diff\n@@ -7 +7 @@\n-a\n+b\n```", 30, real);
    assert.deepEqual(diff.map(stripAnsi), ["diff", "   7    − a" + " ".repeat(19), "      7 + b" + " ".repeat(19)]);
    assert.ok(diff[1].includes("\x1b[48;2;45;21;23m"), "tinted");
  });

  test("prose wraps at the prose width; code and tables may use the full width", () => {
    const text = "word ".repeat(20) + "\n\n```\n" + "x".repeat(50) + "\n```";
    const rows = markdown(text, 30, plain, 60);
    assert.ok(rows.slice(0, 4).every((r) => stringWidth(r) <= 30));
    assert.ok(rows.includes("  " + "x".repeat(50)), "the code line is not wrapped");
    const reply = assistantText(text, 80, plain, markdown);
    assert.ok(reply.includes("    " + "x".repeat(50)));
  });

  test("every row fits the width, with CJK and long words", () => {
    for (const w of [20, 40, 79])
      for (const r of markdown(SAMPLE + "x".repeat(200), w, real)) assert.ok(stringWidth(r) <= w, `${w}: ${stripAnsi(r)}`);
    const cjk = markdown("中文段落也会按宽度正确换行", 9, real);
    assert.deepEqual(cjk, ["中文段落", "也会按宽", "度正确换", "行"]);
    const marks = markdown("先读取文件，然后**运行测试**。结果（全部通过）！", 12, real).map(stripAnsi);
    assert.deepEqual(marks, ["先读取文件，", "然后运行测", "试。结果（全", "部通过）！"]);
  });

  test("streamed in any chunk sizes, the committed rows equal the whole render", () => {
    const whole = markdown(SAMPLE, 50, real);
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
    for (let run = 0; run < 40; run++) {
      const s = new MarkdownStream(50, real);
      const rows = [];
      for (let i = 0; i < SAMPLE.length; ) {
        const n = 1 + Math.floor(rand() * 12);
        rows.push(...s.push(SAMPLE.slice(i, i + n)));
        s.pending();
        i += n;
      }
      rows.push(...s.end());
      assert.deepEqual(rows, whole, `run ${run}`);
    }
  });

  test("an open fence or table stays pending until it ends; committed rows never change", () => {
    const s = new MarkdownStream(80, look);
    assert.deepEqual(s.push("Intro\n\n```ts\nconst a"), ["Intro"]);
    assert.deepEqual(s.pending(), ["", "<muted>ts</>", "  <synKeyword>const</> a"]);
    assert.deepEqual(s.push(" = 1;\n"), []);
    assert.deepEqual(s.push("```\n"), ["", "<muted>ts</>", "  <synKeyword>const</> a = <synNumber>1</>;"]);
    assert.deepEqual(s.push("| a |\n|---|\n| 1 |\n"), []);
    const box = ["<muted>╭─────╮</>", "<muted>│</> <b>a  </b> <muted>│</>", "<muted>├─────┤</>", "<muted>│</> 1   <muted>│</>", "<muted>╰─────╯</>"];
    assert.deepEqual(s.pending(), box, "no blank line in the source, none on screen");
    assert.deepEqual(s.push("\nafter"), box);
    assert.deepEqual(s.pending(), ["", "after"]);
    assert.deepEqual(s.end(), ["", "after"]);
  });

  test("escape sequences, OSC 52 and bidi controls in any block are shown, never sent", () => {
    const evil = "\x1b]52;c;aGk=\x07 \x1b[2J ‮ evil \x9b31m";
    const text = `# ${evil}\n- ${evil}\n> ${evil}\n| ${evil} |\n|---|\n| ${evil} |\n\`\`\`ts\n${evil}\n\`\`\`\n\`${evil}\` [${evil}](http://x)\n`;
    const rows = markdown(text, 200, real).join("\n");
    assert.ok(!/\x1b\]|\x1b\[2J|‮|\x9b/.test(rows), JSON.stringify(rows));
    assert.ok(rows.includes("^[]52;c;aGk=^G") && rows.includes("\\u202e") && rows.includes("\\x9b"));
    assert.ok(!stripAnsi(rows).includes("\x1b"));
  });

  test("plugs into assistantText as its renderer", () => {
    assert.deepEqual(assistantText("**hi**\n\n- x", 80, look, markdown), ["● <b>hi</b>", "", "  <muted>•</> x"]);
  });
});
