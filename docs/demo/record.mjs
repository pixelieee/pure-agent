// Records a real interactive pure session as an asciicast v2 file.
//
//   npm install --no-save node-pty@1
//   DEMO_MODEL=<provider/model> [DEMO_CONFIG=<a pure config.json>] node docs/demo/record.mjs <pure main.js> <project dir> <out.cast> -- <task>
//
// pure starts with a fresh PURE_HOME, so the recorder's own config, sessions and history stay out of the recording;
// DEMO_CONFIG is copied in when the model needs a provider declared there.
//
// pure runs in a pseudo-terminal exactly as a user would start it. The script types the task, and when an
// approval prompt is on screen it waits a moment and presses y ("Yes"). Nothing else is scripted: every byte
// pure prints is written to the cast with the time it arrived, and the keys the script pressed are kept as
// input events. The recording ends once the screen has not changed for QUIET_MS after an approval.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import xterm from "@xterm/headless";
import pty from "node-pty";

const [main, dir, out, sep, ...rest] = process.argv.slice(2);
if (!main || !dir || !out || sep !== "--" || !rest.length) throw new Error("usage: record.mjs <main.js> <dir> <out.cast> -- <task>");
const task = rest.join(" ");
const COLS = Number(process.env.COLS ?? 96);
const ROWS = Number(process.env.ROWS ?? 28);
const QUIET_MS = 8000;
const MODEL = process.env.DEMO_MODEL;
if (!MODEL) throw new Error("set DEMO_MODEL, e.g. openai/gpt-6.3-astra");

const home = fs.mkdtempSync(path.join(os.tmpdir(), "pure-demo-home-"));
fs.mkdirSync(path.join(home, ".pure"));
if (process.env.DEMO_CONFIG) fs.copyFileSync(process.env.DEMO_CONFIG, path.join(home, ".pure", "config.json"));
const env = { ...process.env, PURE_HOME: path.join(home, ".pure"), TERM: "xterm-256color", COLORTERM: "truecolor" };
const term = new xterm.Terminal({ cols: COLS, rows: ROWS, scrollback: 2000, allowProposedApi: true });
const p = pty.spawn(process.execPath, [main, "-m", MODEL, "--effort", "high"], { name: "xterm-256color", cols: COLS, rows: ROWS, cwd: dir, env });

const t0 = performance.now();
const now = () => (performance.now() - t0) / 1000;
const events = [];
p.onData((d) => {
  events.push([Number(now().toFixed(4)), "o", d]);
  term.write(d);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const screen = () => {
  const b = term.buffer.active;
  const lines = [];
  for (let y = 0; y < ROWS; y++) lines.push(b.getLine(b.viewportY + y)?.translateToString(true) ?? "");
  return lines.join("\n");
};
/** Resolves once the visible screen has not changed for ms (or after limit). */
const stable = async (ms, limit) => {
  const end = performance.now() + limit;
  let seen = screen();
  let since = performance.now();
  while (performance.now() < end) {
    await sleep(100);
    const shown = screen();
    if (shown !== seen) (seen = shown), (since = performance.now());
    else if (performance.now() - since >= ms) return;
  }
};
const send = (s) => {
  events.push([Number(now().toFixed(4)), "i", s]);
  p.write(s);
};

let exited = false;
p.onExit(() => (exited = true));

// The start screen may animate, so wait for it to settle on screen rather than for silence.
await stable(1200, 15_000);
for (const ch of task) {
  send(ch);
  await sleep(35 + Math.random() * 45);
}
await sleep(500);
send("\r");

const deadline = performance.now() + 8 * 60_000;
let approvals = 0;
let answeredAt = 0;
const ANSWER_GAP_MS = 1500;
let settledScreen = "";
let settledAt = performance.now();
while (!exited && performance.now() < deadline) {
  await sleep(200);
  const s = screen();
  // An approval prompt ends with its key hints. Parallel tool calls queue several prompts back to back, so a
  // prompt still showing ANSWER_GAP_MS after the last answer is the next one.
  const asking = /y yes \| a always \| n no/.test(s);
  if (asking && performance.now() - answeredAt > ANSWER_GAP_MS) {
    await sleep(1200);
    send("y");
    approvals++;
    answeredAt = performance.now();
    continue;
  }
  if (s !== settledScreen) (settledScreen = s), (settledAt = performance.now());
  else if (approvals && !asking && performance.now() - settledAt > QUIET_MS) break;
}

const header = { version: 2, width: COLS, height: ROWS, timestamp: Math.floor(Date.now() / 1000), env: { TERM: "xterm-256color", SHELL: "pure" }, title: `pure: ${task}` };
fs.writeFileSync(out, `${[header, ...events].map((e) => JSON.stringify(e)).join("\n")}\n`);
console.log(JSON.stringify({ events: events.length, seconds: now().toFixed(1), approvals, sessions: path.join(home, ".pure", "sessions") }));
p.kill();
process.exit(0);
