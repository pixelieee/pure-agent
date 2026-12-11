import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { KeyDecoder, keyId, PasteBurst } from "../packages/tui/dist/index.js";

const recorded = JSON.parse(readFileSync(new URL("./fixtures/tui-keys-conpty.json", import.meta.url), "utf8"));
const bytes = (hex) => Buffer.from(hex.split(" ").map((h) => parseInt(h, 16))).toString("utf8");
const show = (events) => events.map((e) => (e.kind === "key" ? keyId(e) : `${e.kind}:${e.text ?? e.data}`)).join(" ");
const decode = (chunks, platform = "linux") => {
  const d = new KeyDecoder(platform);
  const out = [];
  for (const c of [].concat(chunks)) out.push(...d.feed(c));
  return [...out, ...d.flush()];
};

// What each recorded key should decode to. Without win32-input-mode the console drops Shift on
// Enter, Ctrl on Backspace (Windows sends \b) and Shift on Ctrl+letters, and sends nothing for Ctrl+Space.
const LOST = { "shift+enter": "enter", "ctrl+enter": "ctrl+j", "ctrl+backspace": "backspace", "ctrl+space": "" };
const EXPECT = { "ctrl+shift+a": "ctrl+a", A: "shift+a", cjk: "中", emoji: "😀", "altgr+q(@)": "@", "bracketed-paste": "paste:hello\nworld" };

describe("tui key decoder", () => {
  for (const mode of ["vt", "win32"])
    test(`keys recorded under ConPTY (${mode})`, () => {
      const seen = new Set();
      for (const [name, hex] of recorded[mode]) {
        if (name === "vt-paste-burst") continue;
        seen.add(name);
        const want = (mode === "vt" && LOST[name] !== undefined ? LOST[name] : EXPECT[name]) ?? name;
        assert.equal(show(decode(bytes(hex), "win32")), want, name);
      }
      assert.ok(seen.has("shift+enter") && seen.has("alt+m") && seen.size > 40);
      if (mode === "win32") assert.ok(seen.has("ctrl+space"));
    });

  test("win32-input-mode text keeps its characters", () => {
    const [, hex] = recorded.win32.find(([n]) => n === "a");
    assert.deepEqual(decode(bytes(hex), "win32"), [{ kind: "key", name: "a", text: "a", shift: false, alt: false, ctrl: false }]);
  });

  test("xterm, kitty and modifyOtherKeys sequences", () => {
    for (const [seq, want] of [
      ["\x1b[A", "up"],
      ["\x1bOA", "up"], // application cursor mode
      ["\x1b[1;2A", "shift+up"],
      ["\x1b[1;5D", "ctrl+left"],
      ["\x1b[1;3C", "alt+right"],
      ["\x1b[1;7B", "ctrl+alt+down"],
      ["\x1b[H", "home"],
      ["\x1b[1~", "home"], // rxvt
      ["\x1b[4~", "end"],
      ["\x1b[3;5~", "ctrl+delete"],
      ["\x1b[5~", "pageup"],
      ["\x1bOP", "f1"],
      ["\x1b[1;5P", "ctrl+f1"],
      ["\x1b[15~", "f5"],
      ["\x1b[24;2~", "shift+f12"],
      ["\x1b[Z", "shift+tab"],
      ["\x7f", "backspace"],
      ["\x08", "ctrl+backspace"], // xterm Ctrl+Backspace
      ["\x1b\x7f", "alt+backspace"],
      ["\r", "enter"],
      ["\n", "ctrl+j"],
      ["\x1b\r", "alt+enter"],
      ["\x00", "ctrl+space"],
      ["\x03", "ctrl+c"],
      ["\x1f", "ctrl+_"],
      ["\x1bb", "alt+b"],
      ["\x1bM", "alt+shift+m"],
      ["\x1b[27;2;13~", "shift+enter"], // modifyOtherKeys
      ["\x1b[27;5;105~", "ctrl+i"],
      ["\x1b[13;2u", "shift+enter"], // kitty
      ["\x1b[13;3u", "alt+enter"],
      ["\x1b[27u", "escape"],
      ["\x1b[9;2u", "shift+tab"],
      ["\x1b[97;5u", "ctrl+a"],
      ["\x1b[97;6u", "ctrl+shift+a"],
      ["\x1b[127;5u", "ctrl+backspace"],
      ["\x1b[13;2:1u", "shift+enter"], // press event
      ["\x1b[13;2:3u", ""], // release event, ignored
      ["\x1b[I", ""], // focus in, not a key
    ])
      assert.equal(show(decode(seq)), want, JSON.stringify(seq));
  });

  test("Ctrl+Enter and Ctrl+Shift+Enter in every encoding, and which protocol the input shows", () => {
    // win32-input-mode: Vk 13, Uc 10 with Left Ctrl (8), plus Shift (0x10); key down then up.
    const rec = (uc, cs) => `\x1b[13;28;${uc};1;${cs};1_\x1b[13;28;${uc};0;${cs};1_`;
    const cases = [
      ["win32", rec(10, 8), "ctrl+enter", "win32"],
      ["win32", rec(10, 0x18), "ctrl+shift+enter", "win32"],
      ["win32", rec(13, 0x10), "shift+enter", "win32"],
      ["win32", "\r", "enter", "legacy"], // the console without win32-input-mode: plain bytes
      ["win32", "\n", "ctrl+j", "legacy"],
      ["linux", "\x1b[13;5u", "ctrl+enter", "kitty"],
      ["linux", "\x1b[13;6u", "ctrl+shift+enter", "kitty"],
      ["linux", "\x1b[27;5;13~", "ctrl+enter", "modifyOtherKeys"],
      ["linux", "\x1b[27;6;13~", "ctrl+shift+enter", "modifyOtherKeys"],
      ["linux", "\r", "enter", undefined], // a plain Enter proves nothing outside Windows
    ];
    for (const [platform, seq, want, protocol] of cases) {
      const d = new KeyDecoder(platform);
      assert.equal(show([...d.feed(seq), ...d.flush()]), want, JSON.stringify(seq));
      assert.equal(d.protocol, protocol, JSON.stringify(seq));
    }
    const d = new KeyDecoder("win32");
    d.feed("\r");
    d.feed(rec(10, 8));
    assert.equal(d.protocol, "win32", "a record later upgrades the guess");
  });

  test("a win32 record of LF inside a paste is a newline, not Ctrl+Enter", () => {
    const [, hex] = recorded.win32.find(([n]) => n === "bracketed-paste");
    assert.equal(show(decode(bytes(hex), "win32")), "paste:hello\nworld");
  });

  test("Esc, Alt and sequences cut across chunks", () => {
    assert.equal(show(decode("\x1b")), "escape", "lone Esc after the timeout");
    assert.equal(show(decode("\x1b\x1b")), "escape escape");
    assert.equal(show(decode(["\x1b[", "1;5D"])), "ctrl+left");
    assert.equal(show(decode(["\x1b", "[A"])), "up");
    assert.equal(show(decode(["\x1b[27;2", ";13~"])), "shift+enter");
    assert.equal(show(decode("\x1b[")), "alt+[", "unfinished sequence after the timeout");
    assert.equal(show(decode(["\ud83d", "\ude00"])), "😀");
    const d = new KeyDecoder("linux");
    assert.deepEqual(d.feed("\x1b"), []);
    assert.ok(d.pending);
    assert.equal(show(d.feed("m")), "alt+m", "Esc and m in quick succession");
    assert.equal(d.pending, false);
  });

  test("win32 records cut across chunks", () => {
    const [, hex] = recorded.win32.find(([n]) => n === "shift+enter");
    const s = bytes(hex);
    assert.equal(show(decode([s.slice(0, 9), s.slice(9)], "win32")), "shift+enter");
  });

  test("bracketed paste keeps its bytes literal", () => {
    assert.deepEqual(decode("\x1b[200~a\x1b[Ab\r\nc\x1b[201~x"), [
      { kind: "paste", text: "a\x1b[Ab\nc" },
      { kind: "key", name: "x", text: "x", shift: false, alt: false, ctrl: false },
    ]);
    assert.equal(show(decode(["\x1b[20", "0~one", "\rtwo\x1b[20", "1~"])), "paste:one\ntwo");
  });

  test("win32 records cut inside a paste never leak into it", () => {
    const rec = (ch) => `\x1b[0;0;${ch.codePointAt(0)};1;0;1_`;
    const start = "\x1b[200~", end = "\x1b[201~";
    const all = start + [..."ab中"].map(rec).join("") + rec("\r") + rec("c") + end + rec("x");
    for (let cut = 1; cut < all.length; cut++) {
      const got = show(decode([all.slice(0, cut), all.slice(cut)], "win32"));
      assert.equal(got, "paste:ab中\nc x", `cut at ${cut}: ${JSON.stringify(all.slice(cut - 3, cut + 3))}`);
    }
    for (let cut = 1; cut < 12; cut++) {
      const s = start + "one" + end + "z";
      assert.equal(show(decode([s.slice(0, s.length - cut), s.slice(s.length - cut)])), "paste:one z", `vt cut ${cut}`);
    }
  });

  test("a paste whose end marker never comes ends at flush", () => {
    const d = new KeyDecoder("linux");
    assert.deepEqual(d.feed("\x1b[200~half a paste"), []);
    assert.ok(d.inPaste && !d.pending);
    assert.deepEqual(d.flush(), [{ kind: "paste", text: "half a paste" }]);
    assert.equal(d.inPaste, false);
    assert.equal(show(d.feed("k")), "k", "typing works again");
  });

  test("terminal replies are not keys", () => {
    assert.equal(show(decode("\x1b]11;rgb:0000/0000/0000\x07")), "reply:\x1b]11;rgb:0000/0000/0000\x07");
    assert.equal(show(decode(["\x1b]11;rgb:ff", "ff/ffff/ffff\x1b\\"])), "reply:\x1b]11;rgb:ffff/ffff/ffff\x1b\\");
    assert.equal(show(decode("\x1b[?62;22c")), "reply:\x1b[?62;22c");
    assert.equal(show(decode("\x1b[?2026;2$y")), "reply:\x1b[?2026;2$y");
  });
});

describe("tui paste burst", () => {
  const keys = (s) => new KeyDecoder("win32").feed(s);

  test("a burst with newlines becomes one paste", () => {
    const [, hex] = recorded.vt.find(([n]) => n === "vt-paste-burst"); // conhost: no bracketed paste
    const b = new PasteBurst(8);
    assert.deepEqual(b.push(keys(bytes(hex)), 0), []);
    assert.deepEqual(b.flush(5), [], "still within the burst window");
    assert.deepEqual(b.flush(8), [{ kind: "paste", text: "line1\nline2\n" }]);
  });

  test("a burst split over chunks a few ms apart stays one paste", () => {
    const b = new PasteBurst(8);
    b.push(keys("def f():\r"), 100);
    b.push(keys("\treturn 1\r"), 104);
    assert.deepEqual(b.flush(120), [{ kind: "paste", text: "def f():\n\treturn 1\n" }]);
  });

  test("typing is delivered key by key", () => {
    const b = new PasteBurst(8);
    const out = [...b.push(keys("h"), 0), ...b.push(keys("i"), 60), ...b.push(keys("\r"), 140), ...b.flush(200)];
    assert.equal(show(out), "h i enter");
  });

  test("a pasted CRLF is one newline", () => {
    const b = new PasteBurst(8);
    b.push(keys("one\r\ntwo"), 0);
    assert.deepEqual(b.flush(8), [{ kind: "paste", text: "one\ntwo" }]);
  });

  test("two keys at once are not a paste; a non-text key ends a burst in order", () => {
    const b = new PasteBurst(8);
    assert.equal(show([...b.push(keys("ab"), 0), ...b.flush(10)]), "a b");
    assert.equal(show(b.push(keys("abc\x03"), 20)), "paste:abc ctrl+c");
  });
});
