// The startup banner: the portrait on the left, session info on the right.
// Uses the best graphics the terminal has: a real image (Kitty / iTerm2 protocols, Sixel), 24-bit color blocks,
// or braille. Built by scripts/portrait.mjs into ../assets.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ASSETS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "assets");
const COLS = 24; // portrait width in cells (see scripts/portrait.mjs)

type Mode = "kitty" | "iterm" | "sixel" | "blocks" | "braille";

interface Probe {
  sixel: boolean;
  cell?: { w: number; h: number }; // pixels per cell
}

/**
 * Ask the terminal what it can do: DA1 (`CSI c`; attribute 4 = sixel) and the cell size (`CSI 16 t`).
 * DA1 is answered by every terminal and always last, so its reply ends the wait. 150 ms at most.
 */
function probe(): Promise<Probe> {
  const stdin = process.stdin;
  if (!stdin.isTTY || !process.stdout.isTTY) return Promise.resolve({ sixel: false });
  return new Promise((resolve) => {
    let buf = "";
    const done = () => {
      clearTimeout(timer);
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      const da = /\x1b\[\?([\d;]*)c/.exec(buf);
      const cs = /\x1b\[6;(\d+);(\d+)t/.exec(buf);
      resolve({
        sixel: !!da && da[1].split(";").includes("4"),
        cell: cs ? { h: Number(cs[1]), w: Number(cs[2]) } : undefined,
      });
    };
    const onData = (d: Buffer) => {
      buf += d.toString("latin1");
      if (/\x1b\[\?[\d;]*c/.test(buf)) done();
    };
    const timer = setTimeout(done, 150);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
    process.stdout.write("\x1b[16t\x1b[c");
  });
}

async function detect(): Promise<{ mode: Mode; cell?: Probe["cell"] }> {
  const env = process.env;
  const forced = env.PURE_BANNER as Mode | undefined;
  if (forced && ["kitty", "iterm", "sixel", "blocks", "braille"].includes(forced)) return { mode: forced };
  if (env.TERM === "xterm-kitty" || env.KITTY_WINDOW_ID || env.TERM_PROGRAM === "ghostty") return { mode: "kitty" };
  if (env.TERM_PROGRAM === "iTerm.app" || env.TERM_PROGRAM === "WezTerm") return { mode: "iterm" };
  const p = env.TERM_PROGRAM === "vscode" || env.TMUX ? { sixel: false } : await probe();
  if (p.sixel) return { mode: "sixel", cell: p.cell };
  const truecolor = /truecolor|24bit/i.test(env.COLORTERM ?? "") || !!env.WT_SESSION || env.TERM_PROGRAM === "vscode" || env.TERM_PROGRAM === "Apple_Terminal";
  return { mode: truecolor ? "blocks" : "braille" };
}

const read = (name: string) => fs.readFileSync(path.join(ASSETS, name));

function kitty(png: Buffer, rows: number): string {
  const b64 = png.toString("base64");
  const chunks = b64.match(/.{1,4096}/g) ?? [];
  return chunks
    .map((c, i) => `\x1b_G${i === 0 ? `a=T,f=100,q=2,c=${COLS},r=${rows},` : ""}m=${i < chunks.length - 1 ? 1 : 0};${c}\x1b\\`)
    .join("");
}

/** Print the banner. `info` lines are shown to the right of the portrait. Never throws. */
export async function printBanner(info: string[]): Promise<void> {
  const out = process.stdout;
  const plain = () => out.write(info.join("\n") + "\n");
  try {
    if (!out.isTTY || process.env.NO_COLOR || process.env.PURE_NO_BANNER || (out.columns ?? 80) < COLS + 30) return void plain();
    const { mode, cell } = await detect();
    const pad = `\x1b[${COLS + 3}C`; // move right past the portrait

    if (mode === "blocks" || mode === "braille") {
      const art = read(mode === "blocks" ? "portrait.ans" : "portrait.txt").toString("utf8").replace(/\n$/, "").split("\n");
      const top = Math.max(0, Math.floor((art.length - info.length) / 2));
      art.forEach((line, i) => {
        const text = info[i - top];
        out.write(text === undefined ? `${line}\n` : `${line}\x1b[0m\r${pad}${text}\n`);
      });
      return;
    }

    // Real image: draw it, then walk the cursor back up and write the info beside it.
    const png = read("portrait.png");
    const pxW = png.readUInt32BE(16), pxH = png.readUInt32BE(20);
    let rows = Math.round((COLS * pxH) / pxW / 2);
    if (mode === "kitty") out.write(kitty(png, rows));
    else if (mode === "iterm") out.write(`\x1b]1337;File=inline=1;width=${COLS};height=${rows};preserveAspectRatio=1:${png.toString("base64")}\x07`);
    else {
      const six = read("portrait.six").toString("latin1");
      const m = /"1;1;(\d+);(\d+)/.exec(six);
      const c = cell ?? { w: 10, h: 20 };
      if (m) rows = Math.ceil(Number(m[2]) / c.h);
      out.write(six);
    }
    out.write(`\r\x1b[${rows}A`);
    const top = Math.max(0, Math.floor((rows - info.length) / 2));
    for (let i = 0; i < rows; i++) out.write(`${info[i - top] !== undefined ? `\r${pad}${info[i - top]}` : ""}\x1b[1B`);
    out.write("\r\n");
  } catch {
    plain();
  }
}
