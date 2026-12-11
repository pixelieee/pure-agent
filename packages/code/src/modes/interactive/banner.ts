// The start screen, printed once into scrollback and never repainted: ASCII art with the session info to its
// right. The art is printable ASCII, so it draws the same in every terminal and code page.
//
// - full: ../assets/banner.txt, the notes site's 67x45 portrait, when the window has the rows for all of it.
// - mark: a 6-row "pure" wordmark, for windows from 24 rows and 70 columns. `pure --banner` prints the portrait.
// - line: one header line, for smaller windows, PURE_BANNER=off and PURE_NO_BANNER.
//
// The art is shaded by density in three muted greys, for a dark or light background.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ASSETS = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..", "assets");
export const RAMP = " .:-=+*#%@";
const GAP = 3; // between the art and the info
const FULL = { width: 67, height: 45 };

/** "pure" in block letters, with a dim drop shadow. */
export const WORDMARK = [
  "######  ##  ##  ######  ######",
  "##..##. ##. ##. ##..##. ##..##.",
  "######. ##. ##. ##.  .. ######.",
  "##..... ##. ##. ##.     ##.....",
  "##.     ######. ##.     ######",
  " ..      ......  ..      ......",
];

export type Layout = { kind: "full" } | { kind: "mark" } | { kind: "line" };

/**
 * Which start screen fits: the full portrait from 52 rows and 110 columns (PURE_BANNER=full: from 110 columns,
 * scrolling if it must), the wordmark from 24 rows and 70 columns, else one line.
 */
export function chooseLayout(columns: number, rows: number, setting = ""): Layout {
  if (setting === "off" || setting === "small") return { kind: "line" };
  if (columns >= FULL.width + GAP + 40 && (rows >= 52 || setting === "full")) return { kind: "full" };
  return rows < 24 || columns < 70 ? { kind: "line" } : { kind: "mark" };
}

/** Darkness level 0..9 of an art character: its place in RAMP; the portrait's strokes count as mid. */
export const level = (ch: string): number => {
  const i = RAMP.indexOf(ch);
  return i >= 0 ? i : "'`".includes(ch) ? 1 : ch === "_" ? 3 : 4;
};

export type Theme = "dark" | "light";
export type ColorMode = "none" | "256" | "truecolor";
/** Greys for levels 7-9, 4-6 and 1-3. */
const GREYS: Record<Theme, [string, string, string]> = {
  dark: ["#D0D0D0", "#8A8A8A", "#4E4E4E"],
  light: ["#303030", "#6E7781", "#AEB4BB"],
};

function sgr(hex: string, mode: ColorMode): string {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
  if (mode === "truecolor") return `\x1b[38;2;${r};${g};${b}m`;
  const grey = (r + g + b) / 3; // xterm's grey ramp: 232 (#080808) to 255 (#EEEEEE)
  return `\x1b[38;5;${232 + Math.max(0, Math.min(23, Math.round((grey - 8) / 10)))}m`;
}

/** One portrait line, shaded by density: runs of the same grey share one colour change. */
export function shade(line: string, theme: Theme, mode: ColorMode): string {
  if (mode === "none") return line;
  let out = "";
  let current = -1;
  for (const ch of line) {
    const l = level(ch);
    const tone = l === 0 ? current : l >= 7 ? 0 : l >= 4 ? 1 : 2;
    if (tone !== current) out += sgr(GREYS[theme][tone], mode);
    current = tone;
    out += ch;
  }
  return current >= 0 ? out + "\x1b[39m" : out;
}

/** Cells a character takes: 2 for East Asian wide and fullwidth characters, else 1. */
const cells = (ch: string) => (/[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦\u{20000}-\u{3fffd}]/u.test(ch) ? 2 : 1);
const widthOf = (s: string) => [...s].reduce((n, ch) => n + cells(ch), 0);

/** Fit `s` in `width` cells, marking a cut with "…" at the end, or in the middle (paths keep both ends). */
export function elide(s: string, width: number, where: "end" | "middle" = "end"): string {
  if (widthOf(s) <= width) return s;
  if (width < 1) return "";
  const chars = [...s];
  const take = (from: string[], room: number) => {
    const kept: string[] = [];
    for (const ch of from) {
      if (room < cells(ch)) break;
      kept.push(ch);
      room -= cells(ch);
    }
    return kept;
  };
  if (where === "end") return take(chars, width - 1).join("") + "…";
  const tailRoom = Math.floor((width - 1) / 2);
  const tail = take([...chars].reverse(), tailRoom).reverse();
  return take(chars, width - 1 - widthOf(tail.join(""))).join("") + "…" + tail.join("");
}

export type Tone = "title" | "muted" | "warn" | "plain";
/** One info line: an optional muted label column, the text, and an optional muted note after it. */
export interface InfoLine {
  label?: string;
  text: string;
  note?: string;
  tone?: Tone;
  /** "middle" for paths. */
  elide?: "end" | "middle";
}
export interface Paint {
  bold(s: string): string;
  gray(s: string): string;
  yellow(s: string): string;
}
const LABEL = 6;

function infoLine(l: InfoLine, width: number, paint: Paint): string {
  const label = l.label === undefined ? "" : l.label.padEnd(LABEL);
  const note = l.note ? " " + l.note : "";
  const room = Math.max(1, width - label.length);
  const text = elide(l.text, Math.max(1, room - widthOf(note)), l.elide);
  const rest = elide(note, room - widthOf(text));
  const tone = l.tone ?? "plain";
  const body = tone === "title" ? paint.bold(text) : tone === "muted" ? paint.gray(text) : tone === "warn" ? paint.yellow(text) : text;
  return (label ? paint.gray(label) : "") + body + (rest ? paint.gray(rest) : "");
}

export interface Screen {
  columns: number;
  rows: number;
  theme: Theme;
  color: ColorMode;
  setting?: string;
}

const readLines = (name: string): string[] => {
  try {
    return fs.readFileSync(path.join(ASSETS, name), "utf8").replace(/\r/g, "").replace(/\n+$/, "").split("\n");
  } catch {
    return [];
  }
};

/** The art for a layout, or none. */
export function portrait(layout: Layout): string[] {
  if (layout.kind === "full") return readLines("banner.txt").map((l) => l.trimEnd());
  return layout.kind === "mark" ? WORDMARK : [];
}

/**
 * The start screen as lines. With a portrait, the info sits to its right, vertically centred. In one line,
 * the first info line (the title), the first labelled one (the model) and the cwd, then any warnings.
 */
export function bannerLines(info: InfoLine[], screen: Screen, paint: Paint): string[] {
  const layout = chooseLayout(screen.columns, screen.rows, screen.setting);
  const art = portrait(layout);
  if (!art.length) {
    const cwd = info.find((l) => l.label === "cwd");
    const model = info.find((l) => l.label && l.label !== "cwd");
    const width = screen.columns - 1;
    const title = elide(info[0]?.text ?? "", width);
    let rest = model ? ` · ${model.text}` : "";
    const room = width - widthOf(title + rest) - 3;
    if (cwd && room >= 12) rest += ` · ${elide(cwd.text, room, "middle")}`;
    const header = paint.bold(title) + paint.gray(elide(rest, width - widthOf(title)));
    return [header, ...info.filter((l) => l.tone === "warn").map((l) => infoLine(l, screen.columns - 1, paint))];
  }
  const artWidth = Math.max(...art.map((l) => l.length));
  const width = screen.columns - 1 - artWidth - GAP;
  // Centre the shorter of the art and the info against the taller one.
  const height = Math.max(art.length, info.length);
  const artTop = Math.floor((height - art.length) / 2);
  const infoTop = Math.floor((height - info.length) / 2);
  return Array.from({ length: height }, (_, i) => {
    const line = art[i - artTop] ?? "";
    const l = info[i - infoTop];
    const right = l && (l.text || l.note) ? infoLine(l, width, paint) : "";
    const left = shade(line, screen.theme, screen.color);
    return right ? left + " ".repeat(artWidth + GAP - line.length) + right : left;
  });
}

/** The full portrait alone, shaded, for `pure --banner`. */
export async function printPortrait(): Promise<void> {
  const out = process.stdout;
  const color = colorMode();
  const theme = color === "none" || !out.isTTY ? "dark" : await detectTheme();
  out.write(portrait({ kind: "full" }).map((l) => shade(l, theme, out.isTTY ? color : "none")).join("\n") + "\n");
}

/**
 * The background's lightness from the terminal: COLORFGBG, else an OSC 11 query, answered within 150 ms or
 * taken as dark. A DA1 query is sent after it: every terminal answers that, so its reply ends the wait early.
 */
export function detectTheme(): Promise<Theme> {
  const bg = process.env.COLORFGBG?.split(";").pop();
  if (bg && /^\d+$/.test(bg)) return Promise.resolve(bg === "7" || bg === "15" ? "light" : "dark");
  const stdin = process.stdin;
  if (!stdin.isTTY || !process.stdout.isTTY || process.env.TERM === "dumb") return Promise.resolve("dark");
  return new Promise((resolve) => {
    let buf = "";
    const done = () => {
      clearTimeout(timer);
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      const m = /\]11;rgb:([0-9a-f]+)\/([0-9a-f]+)\/([0-9a-f]+)/i.exec(buf);
      const lum = m ? [m[1], m[2], m[3]].map((h) => parseInt(h, 16) / (16 ** h.length - 1)).reduce((a, b) => a + b) / 3 : 0;
      resolve(lum > 0.5 ? "light" : "dark");
    };
    const onData = (d: Buffer) => {
      buf += d.toString("latin1");
      if (/\x1b\[\?[\d;]*c/.test(buf)) done();
    };
    const timer = setTimeout(done, 150);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
    process.stdout.write("\x1b]11;?\x1b\\\x1b[c");
  });
}

function colorMode(): ColorMode {
  const env = process.env;
  if (env.NO_COLOR) return "none";
  return /truecolor|24bit/i.test(env.COLORTERM ?? "") || env.WT_SESSION || process.platform === "win32" ? "truecolor" : "256";
}

/**
 * Print the start screen once. With a terminal on both ends, the layout that fits; otherwise (piped input or
 * output) only the info lines. Never throws.
 */
export async function printBanner(info: InfoLine[], paint: Paint): Promise<void> {
  const out = process.stdout;
  const env = process.env;
  try {
    if (!out.isTTY || !process.stdin.isTTY) {
      out.write(info.map((l) => infoLine(l, 1000, paint)).join("\n") + "\n");
      return;
    }
    const color = colorMode();
    const screen: Screen = {
      columns: out.columns || 80,
      rows: out.rows || 24,
      theme: color === "none" ? "dark" : await detectTheme(),
      color,
      setting: env.PURE_NO_BANNER ? "off" : env.PURE_BANNER?.toLowerCase(),
    };
    out.write(bannerLines(info, screen, paint).join("\n") + "\n");
  } catch {
    out.write(info.map((l) => l.text).join("\n") + "\n");
  }
}
