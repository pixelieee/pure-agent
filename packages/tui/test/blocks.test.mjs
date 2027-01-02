import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  editHunks,
  assistantText,
  createTheme,
  duration,
  errorBlock,
  glyphs,
  interruptNotice,
  lineDiff,
  liveTail,
  safe,
  shortcutsSheet,
  statusLine,
  stringWidth,
  stripAnsi,
  thinkingBlock,
  tokenCount,
  toolCard,
  turnFooter,
  userBlock,
  wordWrap,
} from "../dist/index.js";

const plain = { theme: createTheme("none", 0), glyphs: glyphs("unicode") };
const dark = { theme: createTheme("dark", 3), glyphs: glyphs("unicode") };
const ascii = { theme: createTheme("none", 0), glyphs: glyphs("ascii") };
const text = (rows) => rows.map(stripAnsi);

const EDIT = { name: "edit", input: { path: "hello.txt", old_text: "hello\n", new_text: "hello\npure\n" }, state: "ok", ms: 412 };
const LONG = Array.from({ length: 21 }, (_, i) => `line ${i + 1}`).join("\n");
const SHELL = { name: "shell", input: { command: "npm test" }, state: "ok", ms: 3200, output: `Exit code: 1\n\nstdout:\n${LONG}\n` };

describe("tui blocks", () => {
  test("ask_user: Ask and the first question; the answers under it, without the lead line", () => {
    const qs = [{ question: "Which database?" }, { question: "Which extras?" }];
    const output = 'The user answered:\n"Which database?" → SQLite\n"Which extras?" → Logs, Metrics';
    assert.deepEqual(text(toolCard({ name: "ask_user", input: { questions: qs }, state: "ok", output }, 60, plain)), [
      "● Ask Which database? (+1 more)",
      '  ⎿  "Which database?" → SQLite',
      '     "Which extras?" → Logs, Metrics',
    ]);
    const dismissed = "The user dismissed the questions without answering. Decide yourself, and don't ask them again.";
    assert.match(
      text(toolCard({ name: "ask_user", input: { questions: qs.slice(0, 1) }, state: "ok", output: dismissed }, 120, plain)).join("\n"),
      /^● Ask Which database\?\n {2}⎿ {2}The user dismissed/,
    );
  });

  test("the user band spans the width, pads a row above and below, and wraps CJK text by cells", () => {
    const rows = userBlock('在 hello.txt 末尾加一行 "pure"，然后运行 git diff', 30, dark);
    assert.ok(rows.length > 3);
    for (const r of rows) {
      assert.equal(stringWidth(r), 30);
      assert.match(r, /\x1b\[48;2;30;30;30m/, "painted with the user band");
    }
    assert.equal(stripAnsi(rows[0]).trim(), "", "padding row");
    assert.equal(stripAnsi(rows.at(-1)).trim(), "", "padding row");
    assert.match(stripAnsi(rows[1]), /^❯ 在/, "marker in column 0, text in column 2");
    assert.match(stripAnsi(rows[2]), /^ {2}\S/, "wrapped rows hang at column 2");
    assert.match(rows[1], /\x1b\[38;2;242;242;242m在/, "the text in the strongest foreground");
    assert.doesNotMatch(rows[1], /\x1b\[1m在/, "not bold");
    assert.deepEqual(text(userBlock("hi", 10, ascii)), ["> hi      "], "no band, so no padding rows");
  });

  test("steered and queued messages carry a muted tag at the right edge", () => {
    const [, row] = userBlock("go on", 30, dark, "steer");
    assert.equal(stripAnsi(row), "❯ go on                 steer ");
    assert.match(row, /\x1b\[38;2;138;138;138msteer/);
    assert.equal(stripAnsi(userBlock("x ".repeat(20), 20, plain, "queued")[0]), "❯ x x x x x  queued ");
  });

  test("assistant text: the marker in column 0 of the first row, prose from column 2, at most 100 cells", () => {
    const rows = text(assistantText("The quick brown fox jumps over the lazy dog.", 20, plain));
    assert.deepEqual(rows, ["● The quick brown", "  fox jumps over the", "  lazy dog."]);
    assert.deepEqual(text(assistantText("Later paragraph.", 20, plain, undefined, false)), ["  Later paragraph."]);
    assert.doesNotMatch(assistantText("hi", 20, dark)[0], /\x1b\[38/, "the marker in the body colour, not a tool colour");
    const wide = text(assistantText("word ".repeat(80), 200, plain));
    assert.ok(wide.every((r) => stringWidth(r) <= 102));
    assert.deepEqual(wordWrap("中文和English混排", 6), ["中文和", "Englis", "h混排"]);
  });

  test("kinsoku: a closing mark never starts a row; the character before it comes down too", () => {
    const s = "我们先读取文件，然后运行测试。结果（全部通过）」很好！对吗？";
    assert.deepEqual(wordWrap(s, 14), ["我们先读取文", "件，然后运行测", "试。结果（全部", "通过）」很好！", "对吗？"]);
    assert.deepEqual(wordWrap("一二三四、五六", 8), ["一二三", "四、五六"]);
    assert.deepEqual(wordWrap("中文中文!", 8), ["中文中", "文!"], "ASCII marks after CJK too");
    for (const w of [6, 7, 8, 9, 10, 11, 12, 13])
      for (const row of wordWrap(s, w).slice(1)) assert.ok(!/^[，。、）」！？]/.test(row), `${w}: ${row}`);
    assert.deepEqual(wordWrap("ab 。。。", 4), ["ab", "。。", "。"], "no character to take along: the mark starts the row");
  });

  test("model text cannot carry escape sequences", () => {
    const evil = "ok\x1b]52;c;aGk=\x07 \x1b[2J‮\r\n\tdone";
    for (const rows of [
      assistantText(evil, 60, plain),
      userBlock(evil, 60, plain),
      errorBlock(evil, 60, plain),
      toolCard({ ...SHELL, output: evil }, 60, plain),
    ])
      assert.doesNotMatch(rows.join(""), /\x1b(?!\[[0-9;]*m)/, "only style sequences");
    assert.equal(safe("a\tb\r\nc​"), "a    b\nc\\u200b");
    assert.equal(safe("a\u3164b\u2800c\u{e0061}"), "a\\u3164b\\u2800c\\u{e0061}", "what shows nothing is written out");
    assert.equal(safe("❤️ 한글 中文"), "❤️ 한글 中文");
  });

  test("thinking is one muted line until expanded", () => {
    assert.deepEqual(text(thinkingBlock(6100, "plan the edit", 60, plain)), ["∴ Thought for 6s"]);
    assert.deepEqual(text(thinkingBlock(6100, "plan the edit", 60, plain, true)), ["∴ Thought for 6s", "  plan the edit"]);
  });

  test("an edit card shows its diff stat, duration and tinted diff", () => {
    const rows = toolCard(EDIT, 60, dark);
    assert.deepEqual(
      text(rows).map((r) => r.trimEnd()),
      ["● Edit hello.txt  +1 −0  0.4s", "  ⎿   1  1   hello", "         2 + pure"],
    );
    assert.match(rows[2], /\x1b\[48;2;18;38;26m/, "added line tinted");
    assert.match(rows[0], /\x1b\[38;2;95;215;135m●/, "done bullet in the success colour");
  });

  test("edit hunks carry the file's line numbers and 3 lines of context", () => {
    const file = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join("\r\n") + "\r\n";
    const hunks = editHunks("edit", { old_text: "l10\nl11", new_text: "ten\nl11\nl11b" }, file);
    assert.deepEqual(
      hunks.flat().map((r) => `${r.old ?? ""}/${r.new ?? ""}${r.op}${r.text}`),
      ["7/7 l7", "8/8 l8", "9/9 l9", "10/-l10", "/10+ten", "11/11 l11", "/12+l11b", "12/13 l12", "13/14 l13", "14/15 l14"],
    );
    assert.deepEqual(
      editHunks("edit", { old_text: "l1", new_text: "one" }, "l1\nl2")
        .flat()
        .map((r) => r.text),
      ["l1", "one", "l2"],
    );
    assert.deepEqual(
      editHunks("edit", { old_text: "zz", new_text: "y" }, file)
        .flat()
        .map((r) => r.old ?? r.new),
      [1, 1],
      "not found: numbered from 1",
    );
    assert.deepEqual(
      editHunks("write", { content: "a\nB\n" }, "a\nb\n")
        .flat()
        .map((r) => r.op),
      [" ", "-", "+"],
    );
    const card = toolCard({ ...EDIT, hunks: hunks }, 60, plain);
    assert.match(text(card)[1], /^ {2}⎿ {3}7 {2}7 {3}l7$/);
  });

  test("several edits in one call: one hunk per area of the file, numbered by its lines; the flat form still shows", () => {
    const file = Array.from({ length: 20 }, (_, i) => `l${i + 1}`).join("\n") + "\n";
    const show = (h) => h.map((hunk) => hunk.map((r) => `${r.old ?? ""}/${r.new ?? ""}${r.op}${r.text}`));
    const edits = [
      { old_text: "l18", new_text: "eighteen" },
      { old_text: "l2\n", new_text: "two\nmore\n" },
    ];
    assert.deepEqual(show(editHunks("edit", { path: "a", edits }, file)), [
      ["1/1 l1", "2/-l2", "/2+two", "/3+more", "3/4 l3", "4/5 l4", "5/6 l5"],
      ["15/16 l15", "16/17 l16", "17/18 l17", "18/-l18", "/19+eighteen", "19/20 l19", "20/21 l20"],
    ]);
    assert.deepEqual(
      editHunks("edit", { path: "a", edits: [{ old_text: "l2", new_text: "two" }] }, "l1\nl2"),
      editHunks("edit", { old_text: "l2", new_text: "two" }, "l1\nl2"),
    );
    assert.deepEqual(
      show(editHunks("edit", { path: "a", edits: [...edits, { old_text: "gone", new_text: "x" }] }, file)).map((h) => h.length),
      [2, 3, 2],
      "a replacement not in the file: each one shown on its own, numbered from 1",
    );
    assert.deepEqual(editHunks("edit", { path: "a", edits: [] }, file), []);
  });

  test("replace_all shows both nearby matches in one edit hunk", () => {
    const hunks = editHunks("edit", { path: "a", old_text: "old", new_text: "new", replace_all: true }, "old\nkeep\nold\n");
    assert.deepEqual(hunks, [
      [
        { op: "-", text: "old", old: 1 },
        { op: "+", text: "new", new: 1 },
        { op: " ", text: "keep", old: 2, new: 2 },
        { op: "-", text: "old", old: 3 },
        { op: "+", text: "new", new: 3 },
      ],
    ]);
  });

  test("replace_all numbers distant matches in separate edit hunks", () => {
    const before = ["old", ...Array.from({ length: 12 }, (_, i) => `keep ${i}`), "old"].join("\n");
    const hunks = editHunks("edit", { path: "a", old_text: "old", new_text: "new\nextra", replace_all: true }, before);
    assert.deepEqual(
      hunks.map((hunk) => hunk.filter((row) => row.op !== " ")),
      [
        [
          { op: "-", text: "old", old: 1 },
          { op: "+", text: "new", new: 1 },
          { op: "+", text: "extra", new: 2 },
        ],
        [
          { op: "-", text: "old", old: 14 },
          { op: "+", text: "new", new: 15 },
          { op: "+", text: "extra", new: 16 },
        ],
      ],
    );
  });

  test("replace_all shows three lines of context around a match deep in a large file", () => {
    const file = Array.from({ length: 250 }, (_, i) => (i === 149 ? "old" : String(i + 1))).join("\n");
    const hunks = editHunks("edit", { old_text: "old", new_text: "new", replace_all: true }, file);
    assert.deepEqual(
      hunks.map((hunk) => hunk.map((r) => [r.op, r.text, r.old, r.new])),
      [
        [
          [" ", "147", 147, 147],
          [" ", "148", 148, 148],
          [" ", "149", 149, 149],
          ["-", "old", 150, undefined],
          ["+", "new", undefined, 150],
          [" ", "151", 151, 151],
          [" ", "152", 152, 152],
          [" ", "153", 153, 153],
        ],
      ],
    );
  });

  test("replace_all shifts later hunk numbers after a multiline replacement in a large file", () => {
    const file = Array.from({ length: 250 }, (_, i) => ([9, 219].includes(i) ? "old" : String(i + 1))).join("\n");
    const hunks = editHunks("edit", { old_text: "old", new_text: "new\nextra", replace_all: true }, file);
    assert.deepEqual(
      hunks.map((hunk) => hunk.length),
      [9, 9],
    );
    assert.deepEqual(
      hunks.map((hunk) => hunk.slice(3, 6).map((r) => [r.op, r.text, r.old ?? r.new])),
      [
        [
          ["-", "old", 10],
          ["+", "new", 10],
          ["+", "extra", 11],
        ],
        [
          ["-", "old", 220],
          ["+", "new", 221],
          ["+", "extra", 222],
        ],
      ],
    );
  });

  test("replace_all shows multiple replacements on the same line once", () => {
    assert.deepEqual(editHunks("edit", { old_text: "old", new_text: "new", replace_all: true }, "old and old\n"), [
      [
        { op: "-", text: "old and old", old: 1 },
        { op: "+", text: "new and new", new: 1 },
      ],
    ]);
  });

  const denseFile = Array.from({ length: 250 }, (_, i) => (i % 7 === 3 ? "old" : `line ${i + 1}`));

  test("replace_all joins dense matches without marking their context as changed", () => {
    const hunks = editHunks("edit", { old_text: "old", new_text: "new", replace_all: true }, denseFile.join("\n"));
    assert.deepEqual(hunks, [
      denseFile.flatMap((text, i) =>
        text === "old"
          ? [
              { op: "-", text, old: i + 1 },
              { op: "+", text: "new", new: i + 1 },
            ]
          : [{ op: " ", text, old: i + 1, new: i + 1 }],
      ),
    ]);
  });

  test("replace_all returns no hunks for a no-op with dense matches", () => {
    assert.deepEqual(editHunks("edit", { old_text: "old", new_text: "old", replace_all: true }, denseFile.join("\n")), []);
  });

  test("an edit without replace_all leaves later matches in context", () => {
    const input = { path: "a", old_text: "old", new_text: "new" };
    for (const edit of [input, { ...input, replace_all: false }]) {
      assert.deepEqual(editHunks("edit", edit, "old\nkeep\nold\n"), [
        [
          { op: "-", text: "old", old: 1 },
          { op: "+", text: "new", new: 1 },
          { op: " ", text: "keep", old: 2, new: 2 },
          { op: " ", text: "old", old: 3, new: 3 },
        ],
      ]);
    }
  });

  test("shell commands in cards are coloured as the shell's language", () => {
    const card = toolCard({ ...SHELL, input: { command: "git diff --stat # check" }, state: "running" }, 60, dark, { shell: "sh" });
    assert.notEqual(card[0], toolCard({ ...SHELL, input: { command: "git diff --stat # check" }, state: "running" }, 60, dark)[0]);
    assert.match(text(card)[0], /Run git diff --stat # check/);
  });

  test("tool output collapses after 3 lines, and expands", () => {
    const rows = text(toolCard(SHELL, 60, plain));
    assert.deepEqual(rows, ["● Run npm test  exit 1  3.2s", "  ⎿  line 1", "     line 2", "     line 3", "     … 18 more lines · ctrl+o"]);
    const dim = toolCard(SHELL, 60, dark);
    assert.match(dim[0], /\x1b\[1mRun\x1b\[22m npm test {2}\x1b\[38;2;138;138;138mexit 1 {2}3\.2s/, "verb bold, target plain, meta muted");
    assert.match(dim[1], /⎿.*\x1b\[38;2;138;138;138mline 1/, "output muted");
    assert.equal(toolCard(SHELL, 60, plain, { expanded: true }).length, 22);
    const four = { ...SHELL, output: "Exit code: 0\n\nstdout:\na\nb\nc\nd\n" };
    assert.equal(toolCard(four, 60, plain).length, 5, "one hidden row is shown instead of a hint");
  });

  test("bullets follow the state", () => {
    const head = (card, o) => toolCard(card, 60, dark, o)[0];
    assert.match(head({ ...SHELL, state: "running", output: undefined }, { frame: 2 }), /\x1b\[38;2;122;184;255m⠹/);
    assert.match(head({ ...SHELL, state: "waiting" }), /\x1b\[38;2;229;192;123m●/);
    assert.equal(toolCard({ ...EDIT, state: "waiting" }, 60, dark).length, 1, "the approval prompt shows the diff, not the waiting card");
    assert.match(head({ ...SHELL, state: "error", output: "boom" }), /\x1b\[38;2;255;107;107m●/);
    const denied = text(toolCard({ name: "write", input: { path: ".env", content: "X=1" }, state: "denied", output: "not env files" }, 60, plain));
    assert.deepEqual(denied, ["● Write .env  +1", "  ⎿  Denied · not env files"]);
    assert.deepEqual(text(toolCard({ ...SHELL, state: "running" }, 60, ascii, { frame: 1 })).slice(0, 1), ["/ Run npm test  exit 1  3.2s"]);
  });

  test("no row is wider than the width, at any width", () => {
    const long = {
      name: "shell",
      input: { command: "echo " + "很长的命令 ".repeat(30) },
      state: "ok",
      ms: 10,
      output: "Exit code: 0\n\nstdout:\n" + "输出 ".repeat(80),
    };
    for (const w of [20, 40, 79, 119])
      for (const rows of [
        toolCard(long, w, dark),
        toolCard(long, w, ascii),
        toolCard({ ...long, state: "running", live: long.output }, w, ascii),
        toolCard(EDIT, w, dark),
        userBlock("字".repeat(100), w, dark),
        assistantText("字".repeat(100), w, dark),
      ])
        for (const r of rows) assert.ok(stringWidth(r) <= w, `${w}: ${stripAnsi(r)}`);
  });

  test("interrupt notice and turn footer", () => {
    assert.deepEqual(text(interruptNotice(plain)), ["  ⎿  Interrupted · tell pure what to do instead"]);
    assert.deepEqual(text(turnFooter({ ms: 24500, files: 1, commands: 2 }, plain)), ["── 24.5s · 1 file · 2 commands ──"]);
    assert.deepEqual(
      text(turnFooter({ ms: 73000, files: 0, commands: 1 }, plain, 30)),
      ["── 1m 13s · 1 command ────────"],
      "a rule across the width",
    );
    assert.equal(stringWidth(turnFooter({ ms: 73000, files: 3, commands: 12 }, dark, 20)[0]), 20, "cut short to the width");
    const [row] = turnFooter({ ms: 400, files: 0, commands: 0 }, dark, 20);
    assert.match(row, /^\x1b\[38;2;58;58;58m──\x1b\[39m\x1b\[38;2;138;138;138m 0\.4s /, "the line in the rule colour, the summary muted");
  });

  test("line diff keeps common lines", () => {
    assert.deepEqual(
      lineDiff("a\nb\nc\n", "a\nB\nc\n").map((d) => d.op + d.text),
      [" a", "-b", "+B", " c"],
    );
  });
});

// Hints as an app passes them (Pure Code's come from its keymap).
const BUSY = [
  [
    ["enter", "queue"],
    ["ctrl+enter", "steer"],
    ["alt+enter", "interrupt & send"],
    ["esc", "stop"],
  ],
  [
    ["enter", "queue"],
    ["ctrl+enter", "steer"],
    ["alt+enter", "interrupt"],
    ["esc", "stop"],
  ],
  [
    ["enter", "queue"],
    ["ctrl+enter", "steer"],
    ["esc", "stop"],
  ],
];
const BUSY_LEGACY = [
  [
    ["enter", "queue"],
    ["alt+enter", "interrupt & send"],
    ["esc", "stop"],
  ],
  [
    ["enter", "queue"],
    ["esc", "stop"],
  ],
];
const SHEET = [
  ["enter", "send · queue if busy"],
  ["ctrl+enter", "steer if busy"],
  ["alt+enter", "interrupt & send"],
  ["shift+enter", "newline"],
  ["esc", "interrupt"],
  ["↑", "history · edit queued"],
  ["/", "commands"],
  ["shift+tab", "cycle mode"],
  ["alt+m", "cycle mode"],
  ["alt+e", "effort"],
  ["ctrl+o", "expand output"],
  ["ctrl+c", "clear · twice to exit"],
  ["ctrl+l", "redraw"],
  ["ctrl+d", "exit"],
];

describe("tui status line", () => {
  const info = { mode: "ask", model: "dev/doubao-seed", effort: "high", context: 12, tokens: 14300, cost: 0.04 };
  test("idle and busy left sides", () => {
    assert.match(stripAnsi(statusLine(info, 100, plain)), /^\? for shortcuts {2,}ask · dev\/doubao-seed · high · ctx 12% · 14\.3k tok · \$0\.04$/);
    const busy = (w, legacy) => stripAnsi(statusLine({ ...info, keys: legacy ? BUSY_LEGACY : BUSY }, w, plain));
    assert.match(busy(120), /^enter queue · ctrl\+enter steer · alt\+enter interrupt & send · esc stop {2,}ask · dev\/doubao-seed/);
    assert.match(busy(79), /^enter queue · ctrl\+enter steer · alt\+enter interrupt & send · esc stop {2,}ask$/);
    assert.match(busy(68), /^enter queue · ctrl\+enter steer · alt\+enter interrupt · esc stop {2,}ask$/);
    assert.match(busy(60), /^enter queue · ctrl\+enter steer · esc stop {2,}ask$/);
    assert.match(busy(79, true), /^enter queue · alt\+enter interrupt & send · esc stop {2,}ask/);
    for (const w of [60, 68, 79, 120]) assert.ok(stringWidth(busy(w)) <= w);
    assert.match(stripAnsi(statusLine({ ...info, notice: "press ctrl+c again to exit" }, 100, plain)), /^press ctrl\+c again to exit/);
  });

  test("items drop from the right as the width shrinks", () => {
    const right = (w) => stripAnsi(statusLine(info, w, plain)).replace(/^\? for shortcuts\s+/, "");
    assert.equal(right(90), "ask · dev/doubao-seed · high · ctx 12% · 14.3k tok · $0.04");
    assert.equal(right(70), "ask · dev/doubao-seed · high · ctx 12% · 14.3k tok");
    assert.equal(right(50), "ask · dev/doubao-seed · high");
    assert.equal(right(30), "ask");
    for (const w of [20, 30, 50, 70, 90]) assert.ok(stringWidth(statusLine(info, w, plain)) <= w);
  });

  test("the mode word and a filling context are coloured", () => {
    assert.match(statusLine({ ...info, mode: "plan" }, 100, dark), /\x1b\[48;2;42;35;66m\x1b\[38;2;195;166;255m plan \x1b\[39m\x1b\[49m/, "a pill");
    assert.match(statusLine(info, 100, dark), /\x1b\[38;2;138;138;138mask\x1b\[39m/, "the default mode is a muted word");
    assert.match(stripAnsi(statusLine({ ...info, mode: "auto" }, 100, dark)), / {2} auto {2}· dev/);
    assert.match(stripAnsi(statusLine({ ...info, mode: "auto" }, 100, plain)), /\s{2}auto · dev/, "no tint, no padding");
    for (const w of [20, 40, 70]) assert.ok(stringWidth(statusLine({ ...info, mode: "accept-edits" }, w, dark)) <= w, String(w));
    assert.match(statusLine({ ...info, context: 90 }, 100, dark), /\x1b\[38;2;255;107;107mctx 90%/);
    assert.match(statusLine({ ...info, context: 65 }, 100, dark), /\x1b\[38;2;229;192;123mctx 65%/);
    assert.match(stripAnsi(statusLine({ ...info, context: 0.3 }, 100, dark)), /ctx <1%/);
    // The app's tone wins over the share: near the compaction point at 40%, and an estimate is marked.
    assert.match(statusLine({ ...info, context: 40, contextTone: "warning" }, 100, dark), /\x1b\[38;2;229;192;123mctx 40%/);
    assert.match(statusLine({ ...info, context: 70, contextTone: "muted" }, 100, dark), /\x1b\[38;2;138;138;138mctx 70%/);
    assert.match(stripAnsi(statusLine({ ...info, context: 3, contextEstimated: true }, 100, dark)), /ctx ~3%/);
  });

  test("formatting", () => {
    assert.deepEqual([999, 14_300, 143_000, 1_250_000].map(tokenCount), ["999", "14.3k", "143k", "1.3M"]);
    assert.deepEqual(
      [400, 24_500, 73_000, 7_500_000].map((ms) => duration(ms)),
      ["0.4s", "24.5s", "1m 13s", "2h 5m"],
    );
  });

  test("the shortcuts sheet uses as many columns as fit", () => {
    const wide = shortcutsSheet(119, plain, SHEET);
    const narrow = shortcutsSheet(40, plain, SHEET);
    assert.ok(wide.length < narrow.length);
    assert.ok([...wide, ...narrow].every((r) => stringWidth(r) <= 119));
    assert.match(stripAnsi(narrow[0]), /^ {2}enter +send · queue if busy$/);
    const at80 = shortcutsSheet(79, plain, SHEET).map(stripAnsi);
    assert.ok(at80.length <= 8 && at80.every((r) => stringWidth(r) <= 79), at80.join("\n"));
    assert.match(at80.join("\n"), /alt\+enter +interrupt & send/);
  });

  test("a running command shows the end of its output so far, with how much came before", () => {
    const live = Array.from({ length: 8 }, (_, i) => `step ${i + 1}`).join("\n") + "\n";
    assert.deepEqual(text(toolCard({ name: "shell", input: { command: "npm test" }, state: "running", live }, 60, plain)), [
      "⠋ Run npm test",
      "  ⎿  … 3 earlier lines",
      "     step 4",
      "     step 5",
      "     step 6",
      "     step 7",
      "     step 8",
    ]);
    assert.deepEqual(text(toolCard({ name: "shell", input: { command: "npm test" }, state: "running", live: "one\n" }, 60, plain)), [
      "⠋ Run npm test",
      "  ⎿  one",
    ]);
    assert.deepEqual(text(toolCard({ name: "shell", input: { command: "npm test" }, state: "running" }, 60, plain)), ["⠋ Run npm test"]);
  });

  test("live output reads as the terminal would leave it: no escapes, a redrawn line as it ends", () => {
    assert.deepEqual(liveTail("\x1b[32mok\x1b[0m\r\nloading 10%\rloading 55%\rloading 100%\n\n"), { earlier: 0, lines: ["ok", "loading 100%"] });
    assert.deepEqual(liveTail("half a li"), { earlier: 0, lines: ["half a li"] });
    assert.deepEqual(liveTail("a\nb\nc", 2), { earlier: 1, lines: ["b", "c"] });
    const card = toolCard({ name: "shell", input: { command: "x" }, state: "running", live: "\x1b]52;c;aGk=\x07pwned\x1b[2J\u202e\n" }, 60, plain);
    assert.doesNotMatch(card.join(""), /\x1b(?!\[[0-9;]*m)|\u202e/, "no escape or bidi control gets through");
  });
});
