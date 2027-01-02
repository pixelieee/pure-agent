import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { ApprovalPrompt, createTheme, glyphs, stringWidth, stripAnsi, Transcript } from "../dist/index.js";

const look = { theme: createTheme("none", 0), glyphs: glyphs("unicode") };
const key = (name, text) => ({ kind: "key", name, text, ctrl: false, alt: false, shift: false });
const ch = (c) => key(c, c);

function setup(width = 60, opts = {}) {
  const out = [];
  let now = 0;
  const t = new Transcript({ look, width: () => width, commit: (rows) => out.push(...rows.map(stripAnsi)), now: () => now, ...opts });
  let time = 0;
  const feed = (event, at = time) => {
    time = now = at;
    t.push({ agent: "agent", time, event });
  };
  return { t, out, feed, setNow: (n) => (now = n) };
}

const usage = { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 3000, cache_creation_input_tokens: 0 };

describe("tui transcript", () => {
  test("a hook's text is shown without control characters, wrapped, and its further lines under the first", () => {
    const { out, feed } = setup(40);
    feed({ type: "hook", event: "PreToolUse", name: "guard", failed: "one\x1b[2J\x07\r\ntwo words that do not fit into the width of the window\n" });
    feed({ type: "hook", event: "Stop", name: "a\x1b[1mb", block: "go on\x1b]0;x\x07" });
    assert.deepEqual(out.slice(0, 1), ["  ⎿  Hook guard failed · one^[[2J^G"]);
    assert.deepEqual(out.slice(1, 3), ["     two words that do not fit into the", "     width of the window"]);
    assert.ok(out.slice(3).join(" ").includes("Hook a^[[1mb keeps the task going"));
    assert.ok(!/[\x00-\x1f]/.test(out.join("")));
    assert.ok(out.every((row) => stringWidth(row) <= 40));
  });
  test("a turn with thinking, streamed text, a tool call and a footer", () => {
    const { t, out, feed } = setup();
    feed({ type: "user", content: "add a line to hello.txt" }, 1000);
    feed({ type: "thinking", delta: "Plan: " }, 1100);
    feed({ type: "thinking", delta: "edit it." }, 1500);
    feed({ type: "text", delta: "I'll edit the file.\n\nFirst" }, 7100);
    assert.deepEqual(t.live(60, 0).map(stripAnsi), ["", "  First"], "the unfinished paragraph stays live, under the reply's marker");
    feed({ type: "text", delta: " paragraph done." }, 7200);
    feed({ type: "model_response", message: { usage, content: [] } }, 7300);
    feed({ type: "tool_call", id: "t1", name: "edit", input: { path: "hello.txt", old_text: "a\n", new_text: "a\nb\n" } }, 7300);
    feed({ type: "approval_request", id: "t1", name: "edit", input: {}, permission: "write" }, 7300);
    assert.match(stripAnsi(t.live(60, 0)[1]), /^● Edit hello\.txt {2}\+1 −0$/, "waiting: no duration yet");
    feed({ type: "approval", id: "t1", allow: true }, 9000);
    feed({ type: "tool_result", id: "t1", name: "edit", output: "Edited hello.txt", isError: false }, 9400);
    feed({ type: "model_response", message: { usage, content: [] } }, 9500);
    feed({ type: "done", stopReason: "end_turn", turns: 2 }, 25500);
    assert.deepEqual(
      out.map((r) => r.trimEnd()),
      [
        "",
        "❯ add a line to hello.txt",
        "",
        "∴ Thinking",
        "  Plan: edit it.",
        "",
        "● I'll edit the file.",
        "",
        "  First paragraph done.",
        "",
        "● Edit hello.txt  +1 −0  0.4s",
        "  ⎿   1  1   a",
        "         2 + b",
        "",
        "── 24.5s · 1 file " + "─".repeat(42),
      ],
    );
    assert.equal(t.usage.context, 4200);
    assert.equal(t.usage.total, 8400);
    assert.equal(t.active, false);
  });

  test("edit cards read the file first, so their diff has the real line numbers", () => {
    const out = [];
    const file = Array.from({ length: 30 }, (_, i) => `row ${i + 1}`).join("\n");
    const t = new Transcript({
      look,
      width: () => 60,
      commit: (rows) => out.push(...rows.map(stripAnsi)),
      read: (p) => (p === "big.txt" ? file : undefined),
    });
    const input = { path: "big.txt", old_text: "row 20", new_text: "row twenty" };
    t.push({ agent: "agent", time: 0, event: { type: "tool_call", id: "e", name: "edit", input } });
    assert.equal(
      t
        .hunksOf("edit", input)
        .flat()
        .find((r) => r.op === "-").old,
      20,
    );
    t.push({ agent: "agent", time: 5, event: { type: "tool_result", id: "e", name: "edit", output: "ok", isError: false } });
    assert.deepEqual(
      out.slice(2, 5).map((r) => r.trimEnd()),
      ["  ⎿  17 17   row 17", "     18 18   row 18", "     19 19   row 19"],
    );
    assert.match(out[5], /^ {5}20 {4}− row 20/);
  });

  test("code fences are not split while streaming", () => {
    const { t, out, feed } = setup();
    feed({ type: "text", delta: "```js\nconst a = 1;\n\nconst b = 2;\n" });
    assert.equal(out.length, 0);
    feed({ type: "text", delta: "```\n\nafter" });
    assert.deepEqual(
      out.map((r) => r.trimEnd()),
      ["", "● ```js", "  const a = 1;", "", "  const b = 2;", "  ```"],
    );
    assert.ok(t.active);
  });

  test("a denied call keeps the reason; an interrupt prints the notice", () => {
    const { out, feed } = setup();
    feed({ type: "user", content: "run it" }, 0);
    feed({ type: "tool_call", id: "s", name: "shell", input: { command: "rm -rf build" } }, 10);
    feed({ type: "approval", id: "s", allow: false, reason: "use npm run clean" }, 20);
    feed({ type: "tool_result", id: "s", name: "shell", output: "use npm run clean", isError: true }, 20);
    feed({ type: "done", stopReason: "interrupted", turns: 1 }, 1000);
    const text = out.map((r) => r.trimEnd()).join("\n");
    assert.match(text, /● Run rm -rf build\n {2}⎿ {2}Denied · use npm run clean/);
    assert.match(text, /⎿ {2}Interrupted · tell pure what to do instead\n\n── 1\.0s ─+$/);
  });

  test("ctrl+o's view: the transcript with every folded output unfolded; the scrollback is left alone", () => {
    const { t, out, feed } = setup();
    const lines = Array.from({ length: 10 }, (_, i) => `l${i}`).join("\n");
    feed({ type: "tool_call", id: "s", name: "shell", input: { command: "ls" } }, 0);
    feed({ type: "tool_result", id: "s", name: "shell", output: `Exit code: 0\n\nstdout:\n${lines}\n`, isError: false }, 100);
    assert.equal(out.length, 1 + 1 + 4);
    assert.ok(t.folded);
    const all = t.expanded();
    assert.equal(all.length, 1 + 10, "the card with all ten lines");
    assert.match(all.join("\n"), /l0[\s\S]*l9/);
    assert.equal(out.length, 6, "nothing more printed");
    assert.equal(t.printed, 1);
  });

  test("a retry note says retrying once", () => {
    const { out, feed } = setup();
    feed({ type: "retry", reason: "retrying (2/4) after cannot connect (ECONNRESET)" }, 0);
    feed({ type: "retry", reason: "overloaded\nmore detail" }, 10);
    assert.deepEqual(
      out.map((r) => r.trim()),
      ["⎿  Retrying (2/4) after cannot connect (ECONNRESET)", "⎿  Retrying · overloaded"],
    );
  });

  test("rows about something beside the task wait for the end of the answer that is being written", () => {
    for (const end of [
      { type: "model_response", message: { usage, content: [] } },
      { type: "retry", reason: "overloaded" },
      { type: "done", stopReason: "interrupted" },
    ])
      for (const smooth of [false, true]) {
        const { t, out, feed } = setup(60, { smooth });
        t.aside(() => ["worker one is done"]);
        assert.deepEqual(out.splice(0), ["", "worker one is done"], "nothing is written");
        feed({ type: "text", delta: "Both done:\n\n1. the tests" });
        t.aside(() => ["worker two is done"]);
        feed({ type: "text", delta: " and\n\n2. the title" });
        assert.ok(!out.includes("worker two is done"), end.type);
        feed(end);
        const said = out.filter((r) => /2\. the title|worker two/.test(r)).map((r) => r.trim());
        assert.deepEqual(said, end.type === "retry" ? ["worker two is done"] : ["2. the title", "worker two is done"], end.type);
        t.aside(() => ["worker three is done"]);
        assert.equal(out.at(-1), "worker three is done");
      }
  });

  test("nor do they stand in thinking that is shown in full, and they have the width of the time when they are printed", () => {
    let width = 60;
    const out = [];
    const t = new Transcript({ look, width: () => width, commit: (rows) => out.push(...rows.map(stripAnsi)), now: () => 0, thinking: "full" });
    const feed = (event) => t.push({ agent: "agent", time: 0, event });
    feed({ type: "thinking", delta: "first line\n" });
    t.aside(() => [`worker one is done at ${width}`]);
    width = 40;
    feed({ type: "thinking", delta: "last line\n" });
    assert.ok(!out.some((r) => r.includes("worker one")));
    feed({ type: "text", delta: "The answer" });
    t.aside(() => ["worker two is done"]);
    feed({ type: "thinking", delta: "once more\n" });
    feed({ type: "text", delta: " goes on." });
    feed({ type: "model_response", message: { usage, content: [] } });
    const order = ["first line", "last line", "worker one is done at 40", "goes on.", "worker two is done"].map((s) =>
      out.findIndex((r) => r.includes(s)),
    );
    assert.deepEqual(
      order,
      order.toSorted((a, b) => a - b),
      out.join("\n"),
    );
    assert.ok(!order.includes(-1), out.join("\n"));
  });

  test("a retry clears uncommitted partial text and thinking from the failed attempt", () => {
    for (const smooth of [false, true]) {
      const textCase = setup(60, { smooth });
      textCase.feed({ type: "text", delta: "Do not " }, 10);
      if (smooth) textCase.t.tick(50);
      textCase.feed({ type: "retry", reason: "compat: the stream ended before the response was complete" }, 60);
      assert.doesNotMatch(textCase.t.live(60, 60).map(stripAnsi).join("\n"), /Do not/, `live text smooth=${smooth}`);
      textCase.feed({ type: "text", delta: "Proceed." }, 70);
      if (smooth) textCase.t.tick(400);
      textCase.feed({ type: "model_response", message: { usage: { input_tokens: 1, output_tokens: 1 } } }, 80);
      const renderedText = textCase.out.join("\n");
      assert.doesNotMatch(renderedText, /Do not/, `smooth=${smooth}`);
      assert.match(renderedText, /Retrying · compat: the stream ended before the\s+response was complete/, `smooth=${smooth}`);
      assert.match(renderedText, /● Proceed\./, `smooth=${smooth}`);

      const thinkCase = setup(60, { smooth });
      thinkCase.feed({ type: "thinking", delta: "stale thought" }, 0);
      if (smooth) thinkCase.t.tick(50);
      thinkCase.feed({ type: "retry", reason: "compat: the stream broke off (aborted)" }, 60);
      assert.doesNotMatch(thinkCase.t.live(60, 60).map(stripAnsi).join("\n"), /stale thought/, `live thinking smooth=${smooth}`);
      thinkCase.feed({ type: "text", delta: "Fresh." }, 70);
      if (smooth) thinkCase.t.tick(400);
      thinkCase.feed({ type: "model_response", message: { usage: { input_tokens: 1, output_tokens: 1 } } }, 80);
      const renderedThink = thinkCase.out.join("\n");
      assert.doesNotMatch(renderedThink, /stale thought/, `thinking smooth=${smooth}`);
      assert.match(renderedThink, /● Fresh\./, `thinking smooth=${smooth}`);
    }
  });

  test("a compaction: a note when it starts, the sizes when it is done, why when it failed", () => {
    const { out, feed } = setup();
    feed({ type: "compaction_start", trigger: "overflow", tokens: 182_400 }, 0);
    feed({ type: "compaction", trigger: "overflow", ok: true, tokensBefore: 182_400, tokensAfter: 9_150 }, 10);
    feed({ type: "compaction", trigger: "manual", ok: false, error: "the summary was empty", tokensBefore: 900 }, 20);
    const rows = out.map((r) => r.trim());
    assert.equal(rows[0], "⎿  Compacting the conversation · about 182k tokens");
    assert.equal(rows[1], "");
    assert.match(rows[2], /^──── compacted · 182k → 9\.2k tokens ─{4,}$/, "a divider");
    assert.equal(rows[3], "⎿  Compaction failed · the summary was empty");
  });

  test("steered messages and nested agents", () => {
    const { t, out } = setup();
    t.push({ agent: "agent/research#1", time: 0, event: { type: "text", delta: "hidden" } });
    t.push({ agent: "agent", time: 0, event: { type: "user", content: [{ type: "text", text: "also this" }], steer: true } });
    assert.deepEqual(
      out.map((r) => r.trimEnd()),
      ["", "❯ also this                                           steer"],
    );
  });

  test("each reply carries one marker; a new reply after a tool call gets its own", () => {
    const { t, out, feed } = setup();
    feed({ type: "text", delta: "One.\n\nTwo." });
    assert.deepEqual(t.live(60, 0).map(stripAnsi), ["", "  Two."]);
    feed({ type: "tool_call", id: "r", name: "read", input: { path: "a" } });
    feed({ type: "tool_result", id: "r", name: "read", output: "1\tx", isError: false });
    feed({ type: "text", delta: "Three." });
    assert.deepEqual(t.live(60, 0).map(stripAnsi), ["", "● Three."]);
    feed({ type: "done", stopReason: "end_turn", turns: 2 });
    assert.deepEqual(
      out.filter((r) => /^\S/.test(r) && !r.startsWith("─")).map((r) => r.trimEnd()),
      ["● One.", "● Read a  1 line", "● Three."],
    );
  });

  test("an error ends running cards", () => {
    const { t, out, feed } = setup();
    feed({ type: "tool_call", id: "r", name: "read", input: { path: "a.ts" } }, 0);
    t.error("cannot reach api.example.com");
    assert.match(out.join("\n"), /● Read a\.ts[\s\S]*Cancelled[\s\S]*● cannot reach api\.example\.com/);
  });
});

describe("tui approval prompt", () => {
  const shell = { id: "1", name: "shell", input: { command: "git diff --stat" }, permission: "exec" };
  test("layout and hotkeys", () => {
    const p = new ApprovalPrompt(shell, look);
    const { rows } = p.rows(60, 20);
    assert.deepEqual(rows.map(stripAnsi).slice(1), [
      "Run this command?",
      "  $ git diff --stat",
      "",
      "❯ 1. Yes",
      "  2. Yes, always for 'git diff …' this session",
      "  3. No, tell pure why",
      "",
      "  y yes · a always · n no · ↑↓ move · esc deny",
    ]);
    assert.deepEqual(new ApprovalPrompt(shell, look).key(ch("y")), { allow: true });
    assert.deepEqual(new ApprovalPrompt(shell, look).key(ch("a")), { allow: true, always: true });
    assert.deepEqual(new ApprovalPrompt(shell, look).key(key("escape")), { allow: false });
    const q = new ApprovalPrompt(shell, look);
    q.key(key("down"));
    assert.deepEqual(q.key(key("enter")), { allow: true, always: true });
  });

  test("no asks for a reason", () => {
    const p = new ApprovalPrompt(shell, look);
    assert.equal(p.key(ch("n")), undefined);
    for (const c of "use npm") p.key(ch(c));
    const { rows, cursor } = p.rows(60, 20);
    assert.equal(stripAnsi(rows[cursor.row]), "❯ 3. No, tell pure why: use npm");
    assert.equal(cursor.col, stringWidth(stripAnsi(rows[cursor.row])));
    assert.deepEqual(p.key(key("enter")), { allow: false, reason: "use npm" });
  });

  const shown = (request, width, height) => new ApprovalPrompt({ ...shell, ...request }, look).rows(width, height).rows.map(stripAnsi);

  test("a long command wraps, so that all of it shows", () => {
    const words = Array.from({ length: 30 }, (_, i) => `word${i}`);
    const rows = shown({ input: { command: `echo ${words.join(" ")} 购物车购物车\nls END` } }, 40, 24);
    assert.ok(rows.every((r) => stringWidth(r) <= 40));
    const preview = rows.slice(2, rows.indexOf(""));
    assert.ok(preview[0].startsWith("  $ echo word0"));
    assert.equal(preview.at(-1), "    ls END");
    assert.ok(preview.slice(1, -1).every((r) => r.startsWith("  ↳ ")));
    assert.equal(
      preview
        .slice(0, -1)
        .map((r) => r.slice(4))
        .join(""),
      `echo ${words.join(" ")} 购物车购物车`,
    );
  });

  test("a command too long for the screen: its start and end show, and how many lines do not", () => {
    const command = Array.from({ length: 40 }, (_, i) => `echo ${i}`).join("\n");
    assert.deepEqual(shown({ input: { command } }, 60, 14).slice(1), [
      "Run this command?",
      "  $ echo 0",
      "    echo 1",
      "  … 35 lines hidden",
      "    echo 37",
      "    echo 38",
      "    echo 39",
      "",
      "❯ 1. Yes",
      "  2. Yes, always for this exact command this session",
      "  3. No, tell pure why",
      "",
      "  y yes · a always · n no · ↑↓ move · esc deny",
    ]);
    for (let height = 8; height < 30; height++)
      for (const reason of [undefined, "a hook asks"]) {
        const p = new ApprovalPrompt({ ...shell, input: { command }, reason }, look);
        const rows = p.rows(60, height).rows.map(stripAnsi);
        assert.ok(rows.length <= height, `${rows.length} rows of ${height}`);
        assert.ok(rows.includes("Run this command?") && rows.includes("    echo 39") && rows.some((r) => r.endsWith("No, tell pure why")));
        const parts = rows.filter((r) => /^ {2}[ $] echo/.test(r)).length;
        assert.ok(rows.includes(`  … ${40 - parts} lines hidden`), rows.join("\n"));
        p.key(ch("n"));
        const typed = p.rows(60, height);
        assert.match(stripAnsi(typed.rows[typed.cursor.row]), /No, tell pure why: $/);
      }
  });

  test("the input of another tool shows to its end too", () => {
    const rows = shown({ name: "mcp__db__query", input: { sql: `SELECT ${"a, ".repeat(60)}END` } }, 50, 24);
    assert.equal(
      rows
        .slice(2, rows.indexOf(""))
        .map((r) => r.slice(4))
        .join(""),
      JSON.stringify({ sql: `SELECT ${"a, ".repeat(60)}END` }),
    );
  });

  test("an edit shows its diff, capped to the rows there are", () => {
    const old = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
    const p = new ApprovalPrompt({ id: "2", name: "edit", input: { path: "a.ts", old_text: old, new_text: "x" }, permission: "write" }, look);
    const { rows } = p.rows(60, 20);
    assert.ok(rows.length <= 20);
    assert.equal(stripAnsi(rows[1]), "Edit a.ts?");
    assert.match(stripAnsi(rows[2]), /^ {3}1 {4}− line 0 *$/);
    assert.match(rows.map(stripAnsi).join("\n"), /… \d+ more lines\n\n❯ 1\. Yes\n {2}2\. Yes, allow all edits this session/);
  });

  test("always for a chain: every rule shows, on more rows when one is too short", () => {
    const command = 'git diff && echo "a" && cat README.md && node --version';
    const p = new ApprovalPrompt({ ...shell, input: { command } }, look, { bash: true });
    assert.equal(p.alwaysLabel, "Yes, always for 'git diff …, echo …, cat …, node --version' this session");
    p.key(key("down"));
    const rows = p.rows(40, 20).rows.map(stripAnsi);
    const at = rows.findIndex((r) => r.startsWith("❯ 2. "));
    const end = rows.findIndex((r) => r.startsWith("  3. No"));
    assert.ok(end > at + 1);
    assert.equal(
      rows
        .slice(at, end)
        .map((r) => r.slice(5))
        .join(""),
      p.alwaysLabel,
    );
    const other = new ApprovalPrompt({ ...shell, input: { command } }, look);
    assert.equal(other.alwaysLabel, "Yes, always for this exact command this session");
  });

  test("the approval prompt keeps to its rows, however long the command", () => {
    const always = (command, width, maxRows) => {
      const rows = new ApprovalPrompt({ ...shell, input: { command } }, look, { bash: true }).rows(width, maxRows).rows.map(stripAnsi);
      assert.ok(rows.length <= maxRows, `${rows.length} rows of ${maxRows}`);
      assert.match(rows.join("\n"), /\? *\n[\s\S]* 1\. Yes\n[\s\S]*3\. No/);
      return rows.join("\n");
    };
    assert.match(always(`git add ${"a".repeat(3000)} 2>/dev/null`, 80, 24), /2\. Yes, always for this exact command this session/);
    assert.match(always(`git add ${"a".repeat(180)} 2>/dev/null`, 24, 12), /2\. Yes, always for[\s\S]*… \d+ more lines\n {2}3\. No/);
    // With one row for them, their start shows.
    assert.match(always("git add a\ngit add b\ngit add c\ngit add d", 60, 8), / 2\. Yes, always for .*…$/m);
    // The rules wrap only while some of the command shows.
    const chain = Array.from({ length: 5 }, (_, i) => `git add ${String(i).repeat(30)}`).join(" && ");
    for (let height = 8; height < 30; height++)
      for (const width of [30, 60, 100]) assert.match(always(chain, width, height), /\$ git add 0[\s\S]*(lines hidden|4{4})[\s\S]* 1\. Yes/);
  });

  test("tool_output feeds the running card; the finished card shows the result as before", () => {
    const { t, out, feed } = setup();
    feed({ type: "user", content: "test" }, 0);
    feed({ type: "tool_call", id: "s", name: "shell", input: { command: "npm test" } }, 10);
    feed({ type: "tool_output", id: "s", delta: "pass 1\npa" }, 20);
    feed({ type: "tool_output", id: "s", delta: "ss 2\n" }, 30);
    feed({ type: "tool_output", id: "other", delta: "not this card" }, 30);
    assert.deepEqual(t.live(60, 0).map(stripAnsi).slice(1, 4), ["⠋ Run npm test", "  ⎿  pass 1", "     pass 2"]);
    feed({ type: "tool_result", id: "s", name: "shell", output: "Exit code: 0\n\nstdout:\npass 1\npass 2\n", isError: false }, 2000);
    assert.ok(!out.join("\n").includes("earlier line"), out.join("\n"));
    assert.match(out.join("\n"), /● Run npm test {2}2\.0s\n {2}⎿ {2}pass 1\n {5}pass 2/);
  });
});
