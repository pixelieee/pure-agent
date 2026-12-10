import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { clusterWidth, graphemes, setAmbiguousWide, stringWidth, stripAnsi, tokens, truncate, UNICODE_VERSION } from "../packages/tui/dist/index.js";

describe("tui width", () => {
  test("table is Unicode 16", () => assert.equal(UNICODE_VERSION, "16.0.0"));

  test("known cases", () => {
    for (const [s, w] of [
      ["", 0],
      ["hello", 5],
      ["中文", 4], // CJK ideographs
      ["日本語のテキスト", 16], // kana
      ["한국어", 6], // precomposed Hangul
      ["\u1112\u1161\u11ab", 2], // the same syllable from conjoining jamo
      ["Ａｂｃ", 6], // fullwidth forms
      ["ｱｲｳ", 3], // halfwidth katakana
      ["。，", 4], // CJK punctuation
      ["😀", 2],
      ["👍🏽", 2], // emoji + skin tone modifier
      ["👨‍👩‍👧‍👦", 2], // ZWJ family
      ["🏳️‍🌈", 2], // flag ZWJ sequence
      ["🇨🇳🇯🇵", 4], // two regional-indicator flags
      ["1️⃣", 2], // keycap
      ["❤️", 2], // text-default emoji with VS16
      ["❤", 1], // without VS16
      ["e\u0301", 1], // e + combining acute
      ["a\u0300\u0301\u0302", 1], // stacked combining marks
      ["\u200b", 0], // zero width space
      ["a\u200db", 2], // ZWJ between letters
      ["\u0e01\u0e34", 1], // Thai consonant + vowel above
      ["\u4dc0", 2], // Yijing hexagram: wide since Unicode 16
      ["\u{1fae8}", 2], // emoji added in Unicode 15
      ["\u{20000}", 2], // CJK extension B
      ["\u{3fffd}", 2], // unassigned plane 3 defaults to wide
      ["±→…", 3], // ambiguous, narrow by default
      ["\x1b[1;31mred\x1b[0m", 3], // SGR
      ["\x1b]8;;https://example.com\x07link\x1b]8;;\x07", 4], // OSC 8 hyperlink, BEL
      ["\x1b]8;;https://example.com\x1b\\link\x1b]8;;\x1b\\", 4], // OSC 8 hyperlink, ST
      ["\x1b[38;2;86;194;230m中\x1b[39m", 2],
    ])
      assert.equal(stringWidth(s), w, JSON.stringify(s));
  });

  test("ambiguous characters are wide when asked", () => {
    setAmbiguousWide(true);
    try {
      assert.equal(stringWidth("±→…"), 6);
      assert.equal(stringWidth("e\u0301"), 1, "combining marks stay zero");
      assert.equal(stringWidth("abc"), 3);
    } finally {
      setAmbiguousWide(false);
    }
  });

  test("clusters keep combining marks and ZWJ sequences together", () => {
    assert.deepEqual(graphemes("e\u0301x👨‍👩‍👧"), ["e\u0301", "x", "👨‍👩‍👧"]);
    assert.equal(clusterWidth("👨‍👩‍👧"), 2);
  });

  test("a tab runs to the next 8-column stop and is drawn as spaces", () => {
    assert.equal(stringWidth("col4\tEND"), 11);
    assert.equal(stringWidth("\t"), 8);
    assert.equal(stringWidth("中文\tx"), 9);
    assert.equal(stringWidth("\x1b[1mab\x1b[22m\tc"), 9, "escapes take no cells before the stop");
    assert.equal(truncate("col4\tEND", 20), "col4    END");
    assert.equal(truncate("col4\tEND", 8), "col4…", "a tab is cut whole");
    assert.ok(!tokens("a\tb").some((t) => t.text.includes("\t")));
  });

  test("stripAnsi removes CSI, OSC and two-character escapes", () => {
    assert.equal(stripAnsi("\x1b[2K\x1b[1Aa\x1b]0;title\x07b\x1b7c\x1b8\x1b(Bd"), "abcd");
  });

  test("truncate cuts at cell boundaries and keeps escapes", () => {
    assert.equal(truncate("abc", 3), "abc");
    assert.equal(truncate("abcdef", 4), "abc…");
    assert.equal(truncate("中文字", 5), "中文…");
    assert.equal(truncate("中文字", 4), "中…", "a wide character never straddles the edge");
    assert.equal(truncate("👨‍👩‍👧abc", 3), "👨‍👩‍👧…");
    assert.equal(truncate("\x1b[31mhello world\x1b[39m", 6), "\x1b[31mhello…\x1b[39m");
    assert.equal(truncate("abcdef", 4, ""), "abcd");
    assert.equal(truncate("abcdef", 0), "");
    for (const s of ["中文字abc", "😀😀😀", "e\u0301e\u0301e\u0301e\u0301"]) for (let w = 0; w < 8; w++) assert.ok(stringWidth(truncate(s, w)) <= w, `${s} @${w}`);
  });
});
