// Picker demo: the model picker with its effort row, the effort scale, and the resume picker.
//   npm run build && node packages/tui/examples/pickers.mjs [model|effort|session]
// PURE_THEME=dark|light picks the palette. Enter commits the choice; Esc or Ctrl+C quits.
import {
  createTheme,
  detectColorLevel,
  detectGlyphs,
  detectSyncOutput,
  EffortPicker,
  glyphs,
  ModelPicker,
  pickTheme,
  Screen,
  sessionPicker,
  Terminal,
} from "../dist/index.js";

const MODELS = [
  {
    id: "claude-opus-5-5",
    provider: "anthropic",
    name: "Claude Opus 5.5",
    family: "claude",
    contextWindow: 1000000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "claude-sonnet-5",
    provider: "anthropic",
    name: "Claude Sonnet 5",
    family: "claude",
    contextWindow: 1000000,
    efforts: ["low", "medium", "high", "xhigh", "max"],
  },
  {
    id: "claude-haiku-5",
    provider: "anthropic",
    name: "Claude Haiku 5",
    family: "claude",
    contextWindow: 200000,
    efforts: ["low", "medium", "high"],
  },
  { id: "gpt-6.1", provider: "openai", name: "GPT-6.1", family: "gpt", contextWindow: 400000, efforts: ["low", "medium", "high", "xhigh"] },
  { id: "gpt-6.1-mini", provider: "openai", name: "GPT-6.1 mini", family: "gpt", contextWindow: 400000, efforts: ["low", "medium", "high"] },
  { id: "deepseek-v4.1", provider: "openai-compatible", name: "DeepSeek V4.1", family: "deepseek", contextWindow: 128000 },
  { id: "deepseek-v4.1-flash", provider: "openai-compatible", name: "DeepSeek V4.1 Flash", family: "deepseek", contextWindow: 128000 },
  { id: "glm-5", provider: "openai-compatible", name: "GLM-5", family: "glm", contextWindow: 200000 },
  {
    id: "doubao-seed-2.0",
    provider: "openai-compatible",
    name: "豆包 Seed 2.0",
    family: "doubao",
    contextWindow: 256000,
    efforts: ["low", "medium", "high"],
  },
];
const HOUR = 3600e3;
const now = Date.now();
const SESSIONS = [
  {
    id: "4f2a91c0-77aa",
    title: "Fix the parser test",
    updated: now - 2 * HOUR,
    firstPrompt: "fix the failing parser test in @test/parser.test.ts",
    turns: 6,
  },
  { id: "9b1e33d2-1c0f", updated: now - 26 * HOUR, firstPrompt: "explain how the renderer commits lines to scrollback", turns: 3 },
  { id: "c07d5e11-8e2b", title: "中文输入换行", updated: now - 5 * 24 * HOUR, firstPrompt: "修复中文输入时光标位置错误的问题", turns: 12 },
  {
    id: "e5a8f640-0d93",
    updated: now - 40 * 24 * HOUR,
    firstPrompt: "add a --json flag to the bench runner and write the report as markdown",
    turns: 9,
  },
];

const term = new Terminal();
let ready = false;
term.start(
  (e) => onEvent(e),
  () => draw(),
);
const background = await term.queryBackground();
const theme = createTheme(
  pickTheme(process.env.PURE_THEME ?? "auto", process.env, background),
  detectColorLevel(process.env, !!process.stdout.isTTY),
);
const look = { theme, glyphs: glyphs(detectGlyphs(process.env, process.platform)) };
const screen = new Screen({
  write: (s) => term.write(s),
  columns: () => term.columns,
  rows: () => term.rows,
  sync: detectSyncOutput(process.env, process.platform),
});
const kind = process.argv[2] ?? "model";
const picker =
  kind === "effort"
    ? new EffortPicker(look, "claude-opus-5-5", MODELS[0].efforts, "high")
    : kind === "session"
      ? sessionPicker(look, SESSIONS, { current: "9b1e33d2-1c0f", note: "this project", now })
      : new ModelPicker(look, { models: MODELS, current: "claude-opus-5-5", effort: "high", note: "from 3 providers", freeText: true });

function draw() {
  if (!ready) return;
  const { lines, cursor } = picker.render(term.columns - 1);
  screen.render(["", ...lines], cursor && { row: cursor.row + 1, col: cursor.col });
}

function quit() {
  screen.stop();
  term.stop();
  process.exit(0);
}

function onEvent(e) {
  if (!ready) return;
  if (e.kind === "key" && e.ctrl && e.name === "c") return quit();
  const r = picker.handle(e);
  if (r?.kind === "cancel") return quit();
  if (r?.kind === "select") screen.commit([theme.fg("muted", `  selected ${JSON.stringify(r.value)}`)]);
  draw();
}

ready = true;
screen.commit([theme.bold(`pure ${kind} picker demo`), theme.fg("muted", "type to filter, arrows to move, enter to choose, esc to quit")]);
draw();
