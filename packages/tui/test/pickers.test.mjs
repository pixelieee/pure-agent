import assert from "node:assert/strict";
import { describe, test } from "node:test";
import xterm from "@xterm/headless";
import {
  age,
  contextLabel,
  createTheme,
  EffortPicker,
  EffortRow,
  glyphs,
  KeyDecoder,
  modelItems,
  ModelPicker,
  Picker,
  Screen,
  sessionPicker,
  stringWidth,
  stripAnsi,
} from "../dist/index.js";

const look = { theme: createTheme("dark", 3), glyphs: glyphs("unicode") };
const MODELS = [
  {
    id: "claude-opus-5-5",
    provider: "anthropic",
    name: "Claude Opus 5.5",
    family: "claude",
    contextWindow: 1000000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
  },
  { id: "gpt-6.1", provider: "openai", name: "GPT-6.1", family: "gpt", contextWindow: 400000, efforts: ["low", "medium", "high"] },
  { id: "claude-haiku-5", provider: "anthropic", name: "Claude Haiku 5", family: "claude", contextWindow: 200000, efforts: ["low", "medium"] },
  { id: "deepseek-v4.1", provider: "openai-compatible", name: "DeepSeek V4.1", family: "deepseek", contextWindow: 128000 },
];
const keys = (bytes) => {
  const d = new KeyDecoder("linux");
  return [...d.feed(bytes), ...d.flush()];
};
const drive = (picker, bytes) =>
  keys(bytes)
    .map((e) => picker.handle(e))
    .at(-1);
const plain = (r) => r.lines.map(stripAnsi);

describe("tui picker", () => {
  const items = ["alpha", "beta", "gamma", "delta", "epsilon"].map((s, i) => ({
    value: s,
    label: s,
    description: `letter ${i + 1}`,
    current: s === "gamma",
  }));

  test("title with a note, filter field, numbered rows, (current), counters and hints", () => {
    const p = new Picker(look, { title: "Pick a letter", note: "greek", items, rows: 3 });
    const r = p.render(50);
    assert.deepEqual(plain(r), [
      "  Pick a letter                              greek",
      "  Filter: type to narrow the list",
      "",
      "    1. alpha            letter 1",
      "    2. beta             letter 2",
      "  ❯ 3. gamma (current)  letter 3",
      "       ↓ 2 more",
      "  ↑↓ select · enter choose · esc cancel",
    ]);
    assert.deepEqual(r.cursor, { row: 1, col: 10 });
    assert.ok(r.lines[0].includes("\x1b[1mPick a letter\x1b[22m"));
  });

  test("typing filters, Enter returns the value, Esc cancels, digits pick without a filter", () => {
    const p = new Picker(look, { title: "t", items });
    assert.deepEqual(drive(p, "eps"), { kind: "handled" });
    assert.equal(p.query, "eps");
    assert.deepEqual(drive(p, "\r"), { kind: "select", value: "epsilon" });
    drive(p, "\x7f\x7f\x7f");
    assert.equal(p.selected.value, "gamma", "a cleared filter selects the current row again");
    assert.deepEqual(drive(p, "\x1b"), { kind: "cancel" });
    const numbered = new Picker(look, { title: "t", items, filter: false });
    assert.deepEqual(drive(numbered, "4"), { kind: "select", value: "delta" });
    assert.equal(numbered.render(40).cursor, undefined);
  });
});

describe("tui model picker", () => {
  test("rows grouped by provider, families together, with name, context and effort columns", () => {
    const rows = modelItems(MODELS, "gpt-6.1");
    assert.deepEqual(
      rows.map((r) => r.label),
      ["claude-opus-5-5", "claude-haiku-5", "gpt-6.1", "deepseek-v4.1"],
    );
    assert.deepEqual(
      rows.map((r) => r.group),
      ["Anthropic", "Anthropic", "OpenAI", "OpenAI-compatible"],
    );
    assert.deepEqual(
      rows.map((r) => [r.description, r.aside]),
      [
        ["Claude Opus 5.5", "  1M ctx  low–max"],
        ["Claude Haiku 5", "200k ctx  low/medium"],
        ["GPT-6.1", "400k ctx  low–high"],
        ["DeepSeek V4.1", "128k ctx"],
      ],
    );
    assert.equal(rows[2].current, true);
    assert.deepEqual([contextLabel(200000), contextLabel(1048576), contextLabel(undefined)], ["200k", "1M", ""]);
  });

  test("↑↓ pick the model, ←→ the effort, which clamps to what the model supports", () => {
    const p = new ModelPicker(look, { models: MODELS, current: "claude-opus-5-5", effort: "xhigh", note: "from api.anthropic.com" });
    assert.equal(p.effort.value, "xhigh");
    drive(p, "\x1b[B");
    assert.equal(p.picker.selected.value.id, "claude-haiku-5");
    assert.equal(p.effort.value, "medium", "xhigh clamps down to medium");
    drive(p, "\x1b[D");
    assert.equal(p.effort.value, "low");
    drive(p, "\x1b[B\x1b[B");
    assert.deepEqual(p.effort.levels, ["low", "medium", "high", "xhigh", "max"], "no reported levels: all of them");
    assert.deepEqual(drive(p, "\r"), { kind: "select", value: { model: MODELS[3], effort: "low" } });
    const v = plain(p.render(80));
    assert.match(v.at(-2), /^ {2}Effort {2}\[low\] medium {2}high {2}xhigh {2}max +higher is slower and costs more$/);
    assert.equal(v.at(-1), "  ↑↓ model · ←→ effort · enter choose · esc cancel");
    assert.ok(v.includes("  OpenAI-compatible"));
    for (const l of v) assert.ok(stringWidth(l) <= 80, l);
  });

  test("filtering drops scattered matches; free text becomes a model id", () => {
    const p = new ModelPicker(look, { models: MODELS, current: "claude-opus-5-5", freeText: true });
    drive(p, "deep");
    assert.deepEqual(plain(p.render(80)).slice(2, 6), [
      "  OpenAI-compatible",
      "  ❯ 1. deepseek-v4.1           DeepSeek V4.1  128k ctx",
      "  other",
      '    2. Use "deep" as model id',
    ]);
    drive(p, "\x15my-model\r");
    const r = drive(p, "\r");
    assert.deepEqual(r, { kind: "select", value: { model: { id: "my-model", provider: "anthropic" }, effort: "high" } });
  });

  test("explicit provider option binds free-text ids even when other providers are listed (#227)", () => {
    const p = new ModelPicker(look, { models: MODELS, provider: "relay", freeText: true });
    drive(p, "custom-id");
    assert.deepEqual(drive(p, "\r"), { kind: "select", value: { model: { id: "custom-id", provider: "relay" }, effort: "high" } });
    const empty = new ModelPicker(look, { models: [], provider: "relay", freeText: true });
    drive(empty, "qwen3");
    assert.deepEqual(drive(empty, "\r"), { kind: "select", value: { model: { id: "qwen3", provider: "relay" }, effort: "high" } });
  });

  test("narrow terminals cut the name, then the id, but keep the context and effort columns", () => {
    const long = [
      {
        id: "openrouter/deepseek-v4.1-flash",
        provider: "openai-compatible",
        name: "DeepSeek V4.1 Flash (OpenRouter 261017)",
        family: "deepseek",
        contextWindow: 256000,
        efforts: ["low", "high", "max"],
      },
      {
        id: "deepseek-v4-pro",
        provider: "openai-compatible",
        name: "DeepSeek V4 Pro",
        family: "deepseek",
        contextWindow: 1000000,
        efforts: ["low", "high", "max"],
      },
      {
        id: "glm-5.2",
        provider: "openai-compatible",
        name: "GLM 5.2",
        family: "glm",
        contextWindow: 1000000,
        efforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
      },
      ...MODELS,
    ];
    const rowsAt = (w) => plain(new ModelPicker(look, { models: long, current: "deepseek-v4-pro" }).render(w)).filter((l) => /\d\. /.test(l));
    assert.deepEqual(rowsAt(80).slice(0, 2), [
      "    1. openrouter/deepseek-v4.1-flash  DeepSeek V4.1 Fl…  256k ctx  low/high/max",
      "  ❯ 2. deepseek-v4-pro (current)       DeepSeek V4 Pro      1M ctx  low/high/max",
    ]);
    for (const w of [80, 70]) {
      const rows = rowsAt(w);
      for (const l of rows) assert.ok(stringWidth(l) <= w, l);
      assert.ok(
        rows[0].endsWith("256k ctx  low/high/max") && rows.some((l) => l.includes("claude-haiku-5") && l.endsWith("200k ctx  low/medium")),
        `${w}: ${rows[0]}`,
      );
    }
    assert.ok(
      rowsAt(80).some((l) => l.includes("GLM 5.2") && l.endsWith("1M ctx  minimal–max")),
      "a run from minimal is a span too",
    );
    assert.deepEqual(rowsAt(46).slice(0, 2), ["    1. openrouter/dee…  256k ctx  low/high/max", "  ❯ 2. deepseek-v4-pro    1M ctx  low/high/max"]);
  });

  test("drawn into a headless terminal: accent selection, muted group and tag", async () => {
    const p = new ModelPicker(look, { models: MODELS, current: "claude-opus-5-5" });
    const term = new xterm.Terminal({ cols: 80, rows: 16, allowProposedApi: true });
    let done = Promise.resolve();
    const screen = new Screen({ write: (s) => (done = done.then(() => new Promise((r) => term.write(s, r)))), columns: () => 80, rows: () => 16 });
    const { lines, cursor } = p.render(79);
    screen.render(lines, cursor);
    await done;
    const buf = term.buffer.active;
    const row = (y) => buf.getLine(y).translateToString(true);
    assert.equal(row(2), "  Anthropic");
    assert.equal(buf.getLine(2).getCell(2).getFgColor(), 0x8a8a8a);
    assert.match(row(3), /^ {2}❯ 1\. claude-opus-5-5 \(current\)/);
    assert.equal(buf.getLine(3).getCell(7).getFgColor(), 0x7ab8ff);
    assert.equal(buf.getLine(3).getCell(24).getFgColor(), 0x8a8a8a);
    assert.deepEqual({ x: buf.cursorX, y: buf.cursorY }, { x: 10, y: 1 });
  });
});

describe("tui effort and session pickers", () => {
  test("the effort scale moves with ←→ and stops at the ends", () => {
    const row = new EffortRow(["low", "medium", "high"]);
    assert.equal(row.value, "high");
    row.key("right");
    assert.equal(row.value, "high");
    const gpt5 = new EffortRow(["minimal", "low", "medium", "high"], "xhigh");
    assert.equal(gpt5.value, "high", "xhigh clamps down to high");
    gpt5.setLevels(["minimal", "low", "medium", "high"], "minimal");
    gpt5.setLevels(["low", "medium", "high", "xhigh", "max"]);
    assert.equal(gpt5.value, "low", "minimal clamps up to the lowest level");
    const p = new EffortPicker(look, "gpt-6.1", ["low", "medium", "high"], "medium");
    assert.deepEqual(drive(p, "\x1b[D\r"), { kind: "select", value: "low" });
    assert.deepEqual(plain(p.render(60)), [
      "  Effort · gpt-6.1",
      "  [low] medium  high         higher is slower and costs more",
      "  ←→ change · enter apply · esc cancel",
    ]);
    const off = new EffortPicker(look, "m", undefined, undefined, "effort is not sent in compatible mode");
    assert.equal(plain(off.render(60))[1], "  effort is not sent in compatible mode");
    assert.deepEqual(drive(off, "\x1b[C\r"), { kind: "cancel" });
  });

  test("sessions: newest first, title or first prompt, age, id, turns; filter on id and prompt", () => {
    const now = Date.UTC(2026, 11, 10, 12);
    const sessions = [
      { id: "aaaa1111-x", updated: now - 40 * 86400e3, firstPrompt: "old\nwork", turns: 2 },
      { id: "bbbb2222-y", title: "Parser fix", updated: now - 2 * 3600e3, firstPrompt: "fix the parser", turns: 6 },
      { id: "cccc3333-z", updated: now - 30e3, firstPrompt: "修复中文光标" },
    ];
    const p = sessionPicker(look, sessions, { current: "bbbb2222-y", now });
    assert.deepEqual(plain(p.render(80)).slice(2, 5), [
      "    1. 修复中文光标          just now · cccc3333",
      "  ❯ 2. Parser fix (current)  2h ago · bbbb2222 · 6 turns · fix the parser",
      "    3. old work              2026-10-31 · aaaa1111 · 2 turns",
    ]);
    drive(p, "aaaa");
    assert.deepEqual(drive(p, "\r"), { kind: "select", value: "aaaa1111-x" });
    assert.deepEqual([age(now - 90e3, now), age(now - 3 * 86400e3, now)], ["1m ago", "3d ago"]);
  });
});
