// Turns a recorded session (asciicast v2) into the frames the demo page plays.
//
//   node docs/demo/build.mjs docs/demo/fix-a-failing-test.cast docs/demo/fix-a-failing-test.json
//
// The cast is replayed through a headless xterm, the same terminal emulator VS Code uses, and the screen is
// read back after each burst of output. Each frame keeps only the rows that changed, and identical rows and
// styles are stored once. Pauses longer than MAX_GAP seconds are shortened to MAX_GAP, as asciinema's
// idle_time_limit does; nothing else about the timing changes.
import fs from "node:fs";
import xterm from "@xterm/headless";

const MAX_GAP = 2;
const FRAME = 1 / 30; // output closer together than this is drawn as one frame

const [src, out] = process.argv.slice(2);
if (!src || !out) throw new Error("usage: build.mjs <in.cast> <out.json>");
const [head, ...rest] = fs.readFileSync(src, "utf8").trim().split("\n");
const { width: cols, height: rows } = JSON.parse(head);
const events = rest.map((l) => JSON.parse(l));
const output = events.filter((e) => e[1] === "o");

const term = new xterm.Terminal({ cols, rows, scrollback: 0, allowProposedApi: true });
const write = (s) => new Promise((r) => term.write(s, r));

// The 16 ANSI colours, for anything pure draws with palette colours instead of RGB.
const ANSI = ["#1b1c1e", "#e06c6c", "#8cc084", "#e9b872", "#7aa2d6", "#c49bd6", "#6fbfbf", "#d7d5d1", "#6b6864", "#f08a8a", "#a6d49e", "#f2cc8f", "#9dbde6", "#d6b4e6", "#8fd6d6", "#ffffff"];
function color(mode, value) {
  if (mode === 0x1000000 || mode === 0x2000000) return ANSI[value] ?? xterm256(value); // palette (16 or 256)
  if (mode === 0x3000000) return `#${value.toString(16).padStart(6, "0")}`; // RGB
  return undefined;
}
function xterm256(n) {
  if (n < 16) return ANSI[n];
  if (n >= 232) {
    const v = (8 + (n - 232) * 10).toString(16).padStart(2, "0");
    return `#${v}${v}${v}`;
  }
  const c = n - 16;
  const step = (x) => (x ? 55 + x * 40 : 0).toString(16).padStart(2, "0");
  return `#${step(Math.floor(c / 36))}${step(Math.floor(c / 6) % 6)}${step(c % 6)}`;
}

const styles = [""];
const styleIndex = new Map([["", 0]]);
const lines = [];
const lineIndex = new Map();
const intern = (map, list, key, value) => {
  let i = map.get(key);
  if (i === undefined) map.set(key, (i = list.push(value) - 1));
  return i;
};

function cellStyle(cell) {
  let fg = cell.isFgDefault() ? undefined : color(cell.getFgColorMode(), cell.getFgColor());
  let bg = cell.isBgDefault() ? undefined : color(cell.getBgColorMode(), cell.getBgColor());
  if (cell.isInverse()) [fg, bg] = [bg ?? "var(--t-bg)", fg ?? "var(--t-fg)"];
  const css = [];
  if (fg) css.push(`color:${fg}`);
  if (bg) css.push(`background:${bg}`);
  if (cell.isBold()) css.push("font-weight:600");
  if (cell.isDim()) css.push("opacity:.6");
  if (cell.isItalic()) css.push("font-style:italic");
  if (cell.isUnderline()) css.push("text-decoration:underline");
  return css.join(";");
}

/** One screen row as runs of [text, style]; wide characters take their own cell and are kept once. */
function readRow(y) {
  const line = term.buffer.active.getLine(term.buffer.active.viewportY + y);
  const runs = [];
  if (!line) return runs;
  const cell = term.buffer.active.getNullCell();
  for (let x = 0; x < cols; x++) {
    line.getCell(x, cell);
    if (cell.getWidth() === 0) continue;
    const s = intern(styleIndex, styles, cellStyle(cell), cellStyle(cell));
    const ch = cell.getChars() || " ";
    const lastRun = runs.at(-1);
    if (lastRun && lastRun[1] === s) lastRun[0] += ch;
    else runs.push([ch, s]);
  }
  // Trailing unstyled blanks draw nothing.
  const tail = runs.at(-1);
  if (tail && tail[1] === 0) {
    tail[0] = tail[0].trimEnd();
    if (!tail[0]) runs.pop();
  }
  return runs;
}

const frames = [];
let shown = Array(rows).fill(-1);
let clock = 0;
let prev = 0;
const starts = []; // [cast time, page time] of each burst
let cursorOn = true;
for (let i = 0; i < output.length; ) {
  const start = output[i][0];
  let chunk = "";
  while (i < output.length && output[i][0] - start < FRAME) chunk += output[i++][2];
  await write(chunk);
  clock += Math.min(start - prev, MAX_GAP);
  prev = start;
  starts.push([start, clock]);
  const changed = [];
  for (let y = 0; y < rows; y++) {
    const runs = readRow(y);
    const id = intern(lineIndex, lines, JSON.stringify(runs), runs);
    if (shown[y] !== id) changed.push(y, id);
    shown[y] = id;
  }
  // DECTCEM: the last show or hide in this burst decides whether the cursor is drawn.
  const toggle = [...chunk.matchAll(/\x1b\[\?25([hl])/g)].at(-1);
  if (toggle) cursorOn = toggle[1] === "h";
  const b = term.buffer.active;
  const cursor = cursorOn ? [b.cursorX, b.cursorY] : null;
  const before = frames.at(-1)?.[2];
  if (changed.length || JSON.stringify(cursor) !== JSON.stringify(before)) frames.push([Number(clock.toFixed(3)), changed, cursor]);
}

// When each key the recorder pressed (the task's Enter, each "y" to an approval) lands on the page's clock.
const keys = events
  .filter((e) => e[1] === "i" && (e[2] === "\r" || e[2] === "y"))
  .map(([t, , key]) => {
    const [raw, page] = starts.findLast(([r]) => r <= t) ?? [0, 0];
    return [Number((page + Math.min(t - raw, MAX_GAP)).toFixed(3)), key === "\r" ? "enter" : "y"];
  });
fs.writeFileSync(out, JSON.stringify({ cols, rows, duration: Number(clock.toFixed(3)), keys, styles, lines, frames }));
console.log(`${frames.length} frames, ${lines.length} rows, ${styles.length} styles, ${clock.toFixed(1)} s`);
