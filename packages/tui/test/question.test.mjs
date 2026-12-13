import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createTheme, glyphs, QuestionPrompt, stripAnsi } from "../dist/index.js";

const look = { theme: createTheme("none", 0), glyphs: glyphs("unicode") };
const key = (name, text) => ({ kind: "key", name, text, ctrl: false, alt: false, shift: false });
const ch = (c) => key(c, c);
const type = (p, text) => {
  let a;
  for (const c of text) a = p.key(ch(c));
  return a;
};

const db = {
  question: "Which database?",
  header: "Database",
  options: [{ label: "Postgres (Recommended)", description: "Scales later." }, { label: "SQLite" }],
};
const extras = {
  question: "Which extras?",
  header: "Extras",
  options: [{ label: "Logs" }, { label: "Metrics" }, { label: "Traces" }],
  multiSelect: true,
};
const one = () => new QuestionPrompt({ id: "q1", questions: [db] }, look);
const two = () => new QuestionPrompt({ id: "q1", questions: [db, extras] }, look);

describe("QuestionPrompt", () => {
  test("one question: header, options with descriptions, a row to type into, the keys", () => {
    const { rows, cursor } = one().rows(60, 20);
    assert.deepEqual(rows.map(stripAnsi).slice(1), [
      " Database",
      "Which database?",
      "❯ 1. Postgres (Recommended)",
      "     Scales later.",
      "  2. SQLite",
      "  3. Type your own answer",
      "",
      "  1-2 pick · ↑↓ move · esc dismiss",
    ]);
    assert.equal(cursor, undefined);
  });

  test("a digit or Enter picks; Esc dismisses", () => {
    assert.deepEqual(one().key(ch("2")), { answers: [["SQLite"]] });
    assert.deepEqual(one().key(key("enter")), { answers: [["Postgres (Recommended)"]] });
    const p = one();
    p.key(key("down"));
    assert.deepEqual(p.key(key("enter")), { answers: [["SQLite"]] });
    assert.deepEqual(one().key(key("escape")), { dismissed: true });
    assert.equal(one().key(key("space", " ")), undefined, "space does nothing on a single choice");
  });

  test("typing gives an answer of one's own; an empty one skips", () => {
    const p = one();
    assert.equal(type(p, "MySQL 8"), undefined);
    const { rows, cursor } = p.rows(60, 20);
    assert.equal(stripAnsi(rows[cursor.row]), "❯ 3. MySQL 8");
    p.key(key("backspace"));
    assert.deepEqual(p.key(key("enter")), { answers: [["MySQL"]] });
    const q = one();
    q.key(key("up"));
    assert.deepEqual(q.key(key("enter")), { answers: [[]] });
    const r = one();
    r.paste("Mongo\nDB");
    assert.deepEqual(r.key(key("enter")), { answers: [["Mongo DB"]] });
  });

  test("several questions: tabs, moving between them, answers in order", () => {
    const p = two();
    assert.equal(stripAnsi(p.rows(60, 20).rows[1]), " Database  ·  Extras");
    assert.equal(p.key(ch("1")), undefined, "the first answer moves on");
    assert.equal(p.current, 1);
    const { rows } = p.rows(80, 20);
    assert.deepEqual(rows.map(stripAnsi).slice(1, 3), [" ✓ Database  ·  Extras", "Which extras?"]);
    assert.equal(stripAnsi(rows[3]), "❯ 1. [ ] Logs");
    assert.equal(stripAnsi(rows.at(-1)), "  1-3 toggle · enter done · ↑↓ move · ←→ question · esc dismiss");
    p.key(ch("3"));
    p.key(key("up"));
    p.key(key("space", " "));
    assert.equal(stripAnsi(p.rows(60, 20).rows[4]), "❯ 2. [x] Metrics");
    assert.deepEqual(p.key(key("enter")), { answers: [["Postgres (Recommended)"], ["Metrics", "Traces"]] });
  });

  test("going back changes an answer; Enter on a multi choice with nothing ticked takes the one under the cursor", () => {
    const p = two();
    p.key(key("right"));
    assert.equal(p.key(key("enter")), undefined, "the first question is still open");
    assert.equal(p.current, 0);
    assert.deepEqual(p.key(ch("2")), { answers: [["SQLite"], ["Logs"]] });
  });

  test("short of room, descriptions go first", () => {
    const rows = one().rows(60, 8).rows.map(stripAnsi);
    assert.ok(!rows.includes("     Scales later."));
    assert.ok(rows.includes("  2. SQLite"));
  });
});
