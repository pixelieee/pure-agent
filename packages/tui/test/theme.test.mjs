import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  contrast,
  contrastReport,
  createTheme,
  detectColorLevel,
  detectGlyphs,
  glyphs,
  nearest256,
  parseOsc11,
  pickTheme,
  TOKENS,
} from "../dist/index.js";

const COLOUR_SGR = /\x1b\[(?:[0-9;]*;)?(?:3[0-9]|4[0-9]|9[0-7]|10[0-7])(?:;[0-9;]*)?m/;

describe("tui colour depth", () => {
  test("environment matrix", () => {
    for (const [env, tty, level] of [
      [{}, false, 0],
      [{ TERM: "xterm" }, true, 1],
      [{ TERM: "xterm-256color" }, true, 2],
      [{ TERM: "screen-256color" }, true, 2],
      [{ TERM: "xterm-256color", COLORTERM: "truecolor" }, true, 3],
      [{ COLORTERM: "24bit" }, true, 3],
      [{ WT_SESSION: "x" }, true, 3],
      [{ TERM: "dumb", COLORTERM: "truecolor" }, true, 0],
      [{ NO_COLOR: "1", COLORTERM: "truecolor" }, true, 0],
      [{ NO_COLOR: "1", FORCE_COLOR: "3" }, true, 0],
      [{ NO_COLOR: "" }, true, 1], // empty NO_COLOR is unset (no-color.org)
      [{ FORCE_COLOR: "0", COLORTERM: "truecolor" }, true, 0],
      [{ FORCE_COLOR: "2" }, false, 2],
      [{ FORCE_COLOR: "" }, false, 1],
      [{ FORCE_COLOR: "true" }, false, 1],
      [{ FORCE_COLOR: "9" }, false, 3],
    ])
      assert.equal(detectColorLevel(env, tty), level, JSON.stringify([env, tty]));
  });
});

describe("tui theme", () => {
  test("NO_COLOR and theme none emit no colour, only bold and dim", () => {
    for (const t of [createTheme("dark", 0), createTheme("none", 3)]) {
      assert.equal(t.name, "none");
      for (const token of Object.keys(TOKENS)) {
        assert.doesNotMatch(t.fg(token, "x"), COLOUR_SGR, token);
      }
      for (const token of ["userBg", "diffAddBg", "diffDelBg"]) assert.equal(t.bg(token, "x"), "x", token);
      assert.equal(t.fg("accent", "x"), "\x1b[1mx\x1b[22m");
      assert.equal(t.fg("muted", "x"), "\x1b[2mx\x1b[22m");
      assert.equal(t.fg("success", "x"), "x");
    }
  });

  test("truecolor uses the dark or light value", () => {
    assert.equal(createTheme("dark", 3).fg("accent", "x"), "\x1b[38;2;122;184;255mx\x1b[39m");
    assert.equal(createTheme("light", 3).fg("accent", "x"), "\x1b[38;2;30;107;201mx\x1b[39m");
    assert.equal(createTheme("dark", 3).bg("userBg", "x"), "\x1b[48;2;30;30;30mx\x1b[49m");
  });

  test("256 colours use the nearest palette entry", () => {
    assert.equal(createTheme("dark", 2).fg("accent", "x"), "\x1b[38;5;111mx\x1b[39m");
    assert.equal(nearest256("#000000"), 16);
    assert.equal(nearest256("#FFFFFF"), 231);
    assert.equal(nearest256("#808080"), 244); // grey ramp beats the cube
    assert.equal(nearest256("#FF0000"), 196);
    assert.equal(nearest256("#8A8A8A"), 245);
  });

  test("16 colours and theme ansi use SGR codes and draw no tints", () => {
    for (const t of [createTheme("dark", 1), createTheme("ansi", 3)]) {
      assert.equal(t.fg("accent", "x"), "\x1b[94mx\x1b[39m");
      assert.equal(t.fg("muted", "x"), "\x1b[90mx\x1b[39m");
      assert.equal(t.bg("userBg", "x"), "x");
      assert.equal(t.bg("diffAddBg", "x"), "x");
    }
  });

  test("only the user band, diff tints and mode pills are backgrounds", () => {
    const bgs = ["diffAddBg", "diffAddWordBg", "diffDelBg", "diffDelWordBg", "modeAutoBg", "modeEditsBg", "modePlanBg", "userBg"];
    assert.deepEqual(
      Object.keys(TOKENS)
        .filter((k) => k.endsWith("Bg"))
        .sort(),
      bgs,
    );
    for (const k of bgs) assert.equal(TOKENS[k].ansi, null, k);
  });

  test("every token has both values and valid codes", () => {
    for (const [name, spec] of Object.entries(TOKENS)) {
      assert.match(spec.dark, /^#[0-9A-F]{6}$/, name);
      assert.match(spec.light, /^#[0-9A-F]{6}$/, name);
      assert.ok(spec.ansi === null || (spec.ansi >= 30 && spec.ansi <= 37) || (spec.ansi >= 90 && spec.ansi <= 97), name);
    }
  });

  test("light or dark", () => {
    assert.equal(parseOsc11("\x1b]11;rgb:0c0c/0c0c/0c0c\x07"), "dark");
    assert.equal(parseOsc11("\x1b]11;rgb:fafa/fafa/fafa\x1b\\"), "light");
    assert.equal(parseOsc11("\x1b]11;rgb:ff/ff/ff\x07"), "light");
    assert.equal(parseOsc11("garbage"), undefined);
    assert.equal(pickTheme("light", {}, "dark"), "light");
    assert.equal(pickTheme("auto", { COLORFGBG: "0;15" }, "dark"), "dark", "the OSC 11 answer beats COLORFGBG");
    assert.equal(pickTheme("auto", { COLORFGBG: "0;15" }), "light");
    assert.equal(pickTheme(undefined, { COLORFGBG: "15;default;0" }), "dark");
    assert.equal(pickTheme(undefined, {}), "dark");
  });
});

describe("tui glyphs", () => {
  test("ASCII on conhost, the Linux console and non-UTF-8 locales", () => {
    for (const [env, platform, tier] of [
      [{}, "win32", "ascii"], // conhost
      [{ WT_SESSION: "1" }, "win32", "unicode"],
      [{ TERM_PROGRAM: "vscode" }, "win32", "unicode"],
      [{ ConEmuANSI: "ON" }, "win32", "unicode"],
      [{ TERM: "linux" }, "linux", "ascii"],
      [{ LANG: "C" }, "linux", "ascii"],
      [{ LANG: "en_US.ISO-8859-1" }, "darwin", "ascii"],
      [{ LANG: "C", LC_ALL: "en_US.UTF-8" }, "linux", "unicode"],
      [{ LANG: "zh_CN.utf8" }, "linux", "unicode"],
      [{}, "darwin", "unicode"],
    ])
      assert.equal(detectGlyphs(env, platform), tier, JSON.stringify([env, platform]));
  });

  test("ASCII glyphs are ASCII and both tiers have every role", () => {
    const a = glyphs("ascii");
    const u = glyphs("unicode");
    assert.deepEqual(Object.keys(a).sort(), Object.keys(u).sort());
    for (const [k, v] of Object.entries(a)) if (typeof v === "string") assert.match(v, /^[\x20-\x7e]+$/, k);
    assert.ok(a.spinner.every((s) => /^[\x20-\x7e]$/.test(s)));
    assert.equal(u.prompt, "❯");
    assert.equal(a.result, "`-");
    assert.equal(u.spinner.length, 10);
  });
});

describe("tui contrast", () => {
  test("WCAG ratios", () => {
    assert.equal(contrast("#000000", "#FFFFFF"), 21);
    assert.equal(contrast("#777777", "#777777"), 1);
    assert.equal(contrast("#FFFFFF", "#767676").toFixed(2), "4.54");
  });

  test("every text colour reaches its minimum where it is drawn (body 7:1, the rest 4.5:1)", () => {
    const rows = contrastReport();
    assert.ok(rows.length > 80);
    const low = rows.filter((r) => r.ratio < r.min).map((r) => `${r.theme} ${r.fg} on ${r.on}: ${r.ratio.toFixed(2)} < ${r.min}`);
    assert.deepEqual(low, []);
    for (const theme of ["dark", "light"])
      for (const bg of theme === "dark" ? ["#0C0C0C", "#1E1E1E"] : ["#FFFFFF", "#FAFAFA"])
        assert.ok(
          rows.some((r) => r.theme === theme && r.fg === "muted" && r.on === bg),
          `muted on ${bg} is checked`,
        );
  });
});

describe("colour schemes", async () => {
  const { SCHEMES, findScheme, DEFAULT_SCHEME, createTheme, CONTRAST_RULES, TOKENS, contrast } = await import("../dist/index.js");
  test("every scheme meets the contrast rules, on dark and on light", () => {
    const misses = [];
    for (const s of SCHEMES)
      for (const r of CONTRAST_RULES) {
        const pal = (r.theme === "dark" ? s.dark : s.light) ?? {};
        const hex = (t) => (t.startsWith("#") ? t : t === "fg" ? (r.theme === "dark" ? "#CCCCCC" : "#383A42") : (pal[t] ?? TOKENS[t][r.theme]));
        for (const f of r.fg) for (const b of r.on) if (contrast(hex(f), hex(b)) < r.min) misses.push(`${s.name} ${r.theme} ${f} on ${b}`);
      }
    assert.deepEqual(misses, []);
  });
  test("a scheme recolours tokens; an unknown one falls back to the default", () => {
    assert.ok(findScheme(DEFAULT_SCHEME));
    assert.equal(new Set(SCHEMES.map((s) => s.name)).size, SCHEMES.length, "names are unique");
    const dracula = createTheme("dark", 3, "dracula");
    assert.equal(dracula.hex("accent"), "#BD93F9");
    assert.equal(dracula.fg("accent", "x"), "\x1b[38;2;189;147;249mx\x1b[39m");
    assert.equal(createTheme("light", 3, "dracula").hex("accent"), TOKENS.accent.light, "no light palette: the classic one");
    assert.equal(createTheme("dark", 3, "nope").scheme, "classic");
    assert.equal(createTheme("dark", 3).scheme, "classic");
    assert.equal(createTheme("ansi", 3, "dracula").fg("accent", "x"), "\x1b[94mx\x1b[39m", "16 colours are the terminal's own");
  });
});
