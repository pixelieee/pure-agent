// The frame scheduler and the smooth reveal of streamed text.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createTheme, Frames, glyphs, phaseLine, Reveal, shimmer, stripAnsi, Transcript } from "../dist/index.js";

const look = { theme: createTheme("none", 0), glyphs: glyphs("unicode") };

/** Mock timers and a clock that move together, 1 ms at a time, so a timer set by a frame starts from that frame's time. */
function mockClock(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let ms = 0;
  return {
    now: () => ms,
    advance(by) {
      for (let i = 0; i < by; i++) ms++, t.mock.timers.tick(1);
    },
  };
}

describe("tui motion", () => {
  test("frames: many requests become one frame; nothing ticks when nothing moves", (t) => {
    const clock = mockClock(t);
    let draws = 0;
    let moving = 0;
    const f = new Frames({ draw: () => draws++, next: () => (moving-- > 0 ? 0 : Infinity), now: clock.now });
    for (let i = 0; i < 100; i++) f.request();
    assert.equal(draws, 0, "a request waits for the frame");
    clock.advance(1000);
    assert.equal(draws, 1, "a burst of requests is one frame");
    assert.equal(f.pending, false, "idle: no timer");
    moving = 3;
    f.request();
    clock.advance(1000);
    assert.equal(draws, 5, "one frame, then three more while something moves, then stop");
    assert.equal(f.pending, false);
    f.flush();
    assert.equal(draws, 6, "flush draws at once");
    f.stop();
    f.request();
    clock.advance(1000);
    assert.equal(draws, 6);
  });

  test("frames: at most one every 16 ms", (t) => {
    const clock = mockClock(t);
    const times = [];
    let next = 0;
    const f = new Frames({ draw: () => times.push(clock.now()), next: () => next, now: clock.now });
    const gaps = () => times.slice(1).map((at, i) => at - times[i]);
    f.request();
    clock.advance(100);
    assert.deepEqual(gaps(), [16, 16, 16, 16, 16, 16], "while something moves");
    next = Infinity;
    clock.advance(100);
    times.length = 0;
    for (let i = 0; i < 100; i++) f.request(), clock.advance(1);
    assert.deepEqual(gaps(), [16, 16, 16, 16, 16, 16], "while requests keep coming");
    assert.equal(f.pending, true);
    f.stop();
    clock.advance(100);
    assert.equal(times.length, 7, "stop cancels the frame that was due");
  });

  test("reveal: a burst drains in about 250 ms at a steady rate", () => {
    const r = new Reveal();
    r.push("x".repeat(200));
    const sizes = [];
    while (r.pending) sizes.push(r.take(16).length);
    assert.ok(sizes.length >= 14 && sizes.length <= 22, `${sizes.length} frames`);
    assert.ok(sizes[0] >= 12 && sizes[0] <= 14, `first frame ${sizes[0]}`);
    // Small backlogs still move at 2 graphemes a frame.
    r.push("abcdef");
    assert.deepEqual([r.take(16), r.take(16), r.take(16), r.take(16)], ["ab", "cd", "ef", ""]);
  });

  test("reveal: CJK and emoji count by grapheme and are never split", () => {
    const r = new Reveal();
    r.push("中文👍🏽字");
    assert.equal(r.take(16), "中文");
    assert.equal(r.take(16), "👍🏽字");
    r.push("abc");
    assert.equal(r.flush(), "abc");
    assert.equal(r.pending, false);
  });

  test("transcript: text shows as frames reveal it; a tool call flushes the rest", () => {
    let now = 0;
    const committed = [];
    const t = new Transcript({ look, width: () => 60, commit: (rows) => committed.push(...rows.map(stripAnsi)), smooth: true, now: () => now });
    const env = (event) => ({ agent: "agent", time: now, event });
    t.push(env({ type: "text", delta: "Hello world, this is a reply." }));
    assert.equal(t.live(60, 0).join("").trim(), "", "nothing before a frame");
    assert.ok(t.revealing && t.active);
    t.tick((now = 16));
    t.tick((now = 32));
    const shown = t.live(60, 0).map(stripAnsi).join("").trim();
    assert.ok(shown.length > 0 && shown.length < 29, JSON.stringify(shown));
    // A paragraph break that is not yet revealed is not committed.
    t.push(env({ type: "text", delta: "\n\nSecond paragraph." }));
    t.tick((now = 48));
    assert.deepEqual(committed, []);
    t.push(env({ type: "tool_call", id: "1", name: "read", input: { path: "a.txt" } }));
    assert.equal(t.revealing, false);
    assert.match(committed.join("\n"), /Hello world, this is a reply\.\n\n {2}Second paragraph\./);
  });

  test("transcript: a long open code block draws only its tail while live", () => {
    const committed = [];
    const t = new Transcript({ look, width: () => 80, commit: (rows) => committed.push(...rows.map(stripAnsi)) });
    const code = Array.from({ length: 300 }, (_, i) => `line ${i}`).join("\n");
    t.push({ agent: "agent", time: 0, event: { type: "text", delta: "```js\n" + code + "\n" } });
    const short = t.live(80, 0, 20).map(stripAnsi);
    assert.ok(short.length < 40, `${short.length} rows`);
    assert.match(short.join("\n"), /line 299/);
    assert.doesNotMatch(short.join("\n"), /line 100\b/);
    assert.ok(t.live(80, 0).length > 300, "no height: everything");
    t.push({ agent: "agent", time: 0, event: { type: "text", delta: "```\n\nafter\n\n" } });
    assert.match(committed.join("\n"), /line 0\b[\s\S]*line 100\b[\s\S]*line 299/, "the committed block is whole");
  });

  test("shimmer: a band of up to four tints sweeps left to right; none below 256 colours", () => {
    const dark = createTheme("dark", 3);
    const tints = (s) => [...s.matchAll(/\x1b\[38;2;([\d;]+)m/g)].map((m) => m[1]);
    const at = (ms) => shimmer("Thinking", ms, dark);
    assert.equal(stripAnsi(at(0)), "Thinking");
    assert.ok(new Set(tints(at(700))).size >= 3 && new Set(tints(at(700))).size <= 4, tints(at(700)).join(" "));
    assert.ok(tints(at(700)).includes("242;242;242"), "the peak is the strongest foreground");
    assert.notEqual(at(500), at(900), "it moves");
    assert.equal(at(300), at(1700), "with a 1.4 s period");
    assert.match(shimmer("Writing", 700, createTheme("light", 2)), /\x1b\[38;5;\d+m/, "256 colours: nearest greys");
    for (const t of [createTheme("dark", 1), createTheme("ansi", 3), createTheme("none", 0)]) assert.equal(shimmer("Writing", 700, t), "Writing");
  });

  test("the phase row: spinner, verb, elapsed, tokens; a still bullet while waiting", () => {
    const row = (p) => stripAnsi(phaseLine({ frame: 2, ms: 4200, ...p }, look));
    assert.equal(row({ verb: "Thinking", tokens: 312 }), "⠹ Thinking 4s · ↓ 312 tokens");
    assert.equal(row({ verb: "Writing", tokens: 14_300 }), "⠹ Writing 4s · ↓ 14.3k tokens");
    assert.equal(row({ verb: "Waiting for approval", waiting: true, paint: () => "x" }), "● Waiting for approval 4s");
  });

  test("thinking that arrives in bursts is revealed a little every frame, not a burst at a time", () => {
    let now = 0;
    const committed = [];
    const t = new Transcript({ look, width: () => 80, commit: (rows) => committed.push(...rows.map(stripAnsi)), smooth: true, now: () => now });
    t.thinkingView = "brief";
    const glimpse = () => t.live(80, 0).map(stripAnsi).slice(2).join(" ").trim();
    t.push({ agent: "agent", time: now, event: { type: "thinking", delta: "Let ones = x. Then hundreds = x + 2, tens = 2x." } });
    assert.ok(t.revealing, "frames keep coming while thinking waits to be shown");
    const seen = [];
    for (let i = 0; i < 20; i++) (now += 16), t.tick(now), seen.push(glimpse().length);
    assert.ok(seen[0] > 0 && seen[0] < 10, `starts small: ${seen}`);
    assert.ok(
      seen.every((n, i) => i === 0 || n >= seen[i - 1]),
      "only grows",
    );
    assert.ok(new Set(seen).size >= 10, `grows over many frames: ${seen}`);
    assert.equal(glimpse(), "Let ones = x. Then hundreds = x + 2, tens = 2x.");
    assert.ok(!t.revealing);
    t.push({ agent: "agent", time: now, event: { type: "thinking", delta: " Sum = 4x + 2 = 12." } });
    t.push({ agent: "agent", time: now + 4000, event: { type: "text", delta: "No." } });
    assert.deepEqual(committed, ["", "∴ Thought for 4s"], "text arriving ends it, unrevealed rest and all");
    assert.match(t.expanded().map(stripAnsi).join(" "), /tens = 2x\. Sum = 4x \+ 2 = 12\./, "the full thinking is kept for ctrl+o");
  });

  test("brief: the latest lines, a third of the window at most, then one line; hide: only the heading", () => {
    let now = 0;
    const committed = [];
    const t = new Transcript({ look, width: () => 40, commit: (rows) => committed.push(...rows.map(stripAnsi)), now: () => now });
    t.thinkingView = "brief";
    const env = (event) => ({ agent: "agent", time: now, event });
    t.push(
      env({ type: "thinking", delta: "First I read the file.\nThen I check the tests, which take a while to run because there are many of them.\n" }),
    );
    now = 4200;
    const live = t.live(40, 0, 9).map(stripAnsi);
    assert.equal(live[1], "∴ Thinking");
    assert.deepEqual(
      live.slice(2),
      ["  Then I check the tests, which take a", "  while to run because there are many of", "  them."],
      "the newest three rows, wrapped",
    );
    assert.equal(t.live(40, 0, 60).length, 2 + 4, "a tall window shows more, up to 8");
    assert.deepEqual(committed, [], "nothing in the transcript yet");
    t.thinkingView = "hide";
    assert.deepEqual(t.live(40, 0).map(stripAnsi), ["", "∴ Thinking"]);
    t.push(env({ type: "text", delta: "Done." }));
    assert.deepEqual(committed, ["", "∴ Thought for 4s"]);
    assert.ok(t.folded);
    assert.match(t.expanded().map(stripAnsi).join(" "), /First I read the file\./, "ctrl+o shows it all");
  });

  test("full: thinking goes into the transcript line by line as it is written, under one heading", () => {
    let now = 0;
    const committed = [];
    const t = new Transcript({ look, width: () => 40, commit: (rows) => committed.push(...rows.map(stripAnsi)), now: () => now });
    const env = (event) => ({ agent: "agent", time: now, event });
    t.push(env({ type: "thinking", delta: "**Reading the file**\n\nFirst I read" }));
    assert.deepEqual(committed, ["", "∴ Thinking", "  Reading the file"], "a finished line goes in; a bold line is a heading");
    assert.deepEqual(t.live(40, 0).map(stripAnsi), ["  First I read"], "the line being written stays live, without a second heading");
    t.push(env({ type: "thinking", delta: " it.\nThen the tests, which take a while to run because there are many.\n\nOk" }));
    assert.deepEqual(committed.slice(3), ["", "  First I read it.", "  Then the tests, which take a while to", "  run because there are many."]);
    now = 3000;
    t.push(env({ type: "text", delta: "Done." }));
    assert.deepEqual(committed.slice(7), ["", "  Ok"], "the rest goes in when the answer starts; no folded line after");
    assert.equal(t.folded, false, "nothing folded for ctrl+o");
    assert.deepEqual(t.expanded().map(stripAnsi), committed.slice(1), "its view is the transcript as printed");
  });

  test("reasoning the model keeps to itself says so", () => {
    const committed = [];
    const t = new Transcript({ look, width: () => 60, commit: (rows) => committed.push(...rows.map(stripAnsi)), now: () => 0 });
    t.push({ agent: "agent", time: 0, event: { type: "thinking", delta: "" } });
    assert.equal(t.phase().verb, "Thinking", "the status says it is thinking, not still sending");
    t.push({ agent: "agent", time: 3000, event: { type: "text", delta: "42" } });
    assert.deepEqual(committed, ["", "∴ Thought for 3s · not shared by the model"]);
  });

  test("a running card's verb is painted (the shimmer); a finished one is not", () => {
    const committed = [];
    const t = new Transcript({ look, width: () => 60, commit: (rows) => committed.push(...rows), paint: (s) => `<${s}>` });
    t.push({ agent: "agent", time: 0, event: { type: "tool_call", id: "1", name: "shell", input: { command: "ls" } } });
    assert.match(stripAnsi(t.live(60, 0).join("\n")), /<Run> ls/);
    t.push({ agent: "agent", time: 0, event: { type: "tool_result", id: "1", name: "shell", output: "Exit code: 0", isError: false } });
    assert.doesNotMatch(committed.join("\n"), /</);
  });
});
