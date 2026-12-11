// Renderer demo: a spinner, a box that follows the terminal width, CJK text and committed lines.
//   npm run build && node packages/tui/examples/demo.mjs [seconds]
// Resize the window while it runs; q, Esc or Ctrl+C quits.
import {
  box,
  createTheme,
  detectColorLevel,
  detectGlyphs,
  detectSyncOutput,
  glyphs,
  pickTheme,
  Screen,
  spread,
  stringWidth,
  Terminal,
} from "../dist/index.js";

const term = new Terminal();
const g = glyphs(detectGlyphs(process.env, process.platform));
const theme = createTheme(pickTheme("auto", process.env), detectColorLevel(process.env, !!process.stdout.isTTY));
const screen = new Screen({
  write: (s) => term.write(s),
  columns: () => term.columns,
  rows: () => term.rows,
  sync: detectSyncOutput(process.env, process.platform),
});
const started = Date.now();
let typed = "";
let tick = 0;

function frame() {
  const w = term.columns - 1;
  const secs = ((Date.now() - started) / 1000).toFixed(1);
  const spinner = theme.fg("accent", g.spinner[tick % g.spinner.length]);
  const body = [`中文和 English 混排 · ${w} columns`, `表情 👍🏽 和组合字符 é · ${term.rows} rows`];
  return [
    spread(`${spinner} Working ${secs}s ${theme.fg("muted", `${g.separator} esc to interrupt`)}`, theme.fg("muted", "demo"), w),
    ...box(body, w, g, { title: "Resizable box", border: (s) => theme.fg("rule", s) }),
    ...box([`${theme.fg("accent", g.prompt)} ${typed}`], w, g, { border: (s) => theme.fg("rule", s) }),
    theme.fg("muted", spread(`ask ${g.separator} demo`, `${tick} frames`, w)),
  ];
}

const draw = () => screen.render(frame(), { row: 6, col: 4 + stringWidth(typed) });
const quit = () => {
  clearInterval(timer);
  screen.stop();
  term.stop();
  process.exit(0);
};
term.start((e) => {
  if (e.kind === "paste") typed += e.text.replace(/\n/g, " ");
  else if (e.name === "escape" || (e.ctrl && e.name === "c") || (e.name === "q" && !typed)) return quit();
  else if (e.name === "enter") screen.commit([`${theme.fg("success", g.tool)} committed: ${typed || "(empty)"}`]), (typed = "");
  else if (e.name === "backspace") typed = [...typed].slice(0, -1).join("");
  else if (e.text) typed += e.text;
  draw();
}, draw);
screen.commit([theme.bold("pure tui demo"), theme.fg("muted", "type, press enter to commit, resize the window, q to quit")]);
const timer = setInterval(() => {
  tick++;
  if (tick % 12 === 0) screen.commit([`${theme.fg("success", g.tool)} line ${tick / 12} · 第 ${tick / 12} 行`]);
  draw();
}, g.spinnerInterval);
if (process.argv[2]) setTimeout(quit, Number(process.argv[2]) * 1000);
