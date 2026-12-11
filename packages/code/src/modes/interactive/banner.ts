// The start screen, printed once into scrollback and never repainted.
//
// - card: a rounded box with the "PURE." wordmark (half blocks in one ink, the full stop in gold, lifted by a soft
//   shadow), the session info beside it, then tips and recent sessions. The start screen in every window from
//   60x16, so it looks the same everywhere.
// - full: ../assets/banner.txt, the notes site's 67x45 ASCII portrait with the session info to its right, only
//   when asked for (PURE_BANNER=full). `pure --banner` prints the portrait alone.
// - line: one header line, for small windows, PURE_BANNER=off and PURE_NO_BANNER.
//
// The portrait is shaded by density in three muted greys, for a dark or light background.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTheme, graphemes, nearest256, stringWidth } from "@pure-agent/tui";

const ASSETS = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../..", "assets");
export const RAMP = " .:-=+*#%@";
const GAP = 3; // between the art and the info
const FULL = { width: 67, height: 45 };

/** "PURE." in half blocks: three rows that read as six, sharp in any font with box-drawing glyphs. */
export const WORDMARK = ["██▀▀▄ ██  ██ ██▀▀▄ ██▀▀▀", "██▄▄▀ ██  ██ ██▄▄▀ ██▀▀", "██    ▀█▄▄█▀ ██ ▀▄ ██▄▄▄ ▄"];
/** Where the full stop is: the only gold in the mark. */
const STOP = 25;
const MARK_WIDTH = 26;

export type Layout = { kind: "full" } | { kind: "card" } | { kind: "line" };

/**
 * Which start screen: the card from 16 rows and 60 columns, else one line. The portrait only with
 * PURE_BANNER=full, from 110 columns (scrolling if the window is short).
 */
export function chooseLayout(columns: number, rows: number, setting = ""): Layout {
  if (setting === "off" || setting === "small") return { kind: "line" };
  if (setting === "full" && columns >= FULL.width + GAP + 40) return { kind: "full" };
  return rows < 16 || columns < 60 ? { kind: "line" } : { kind: "card" };
}

/**
 * The wordmark's colours: one ink (near-white on dark, near-black on light), and gold for the full stop alone.
 * Truecolor, the nearest of 256 colours, or plain.
 */
const INK: Record<Theme, { rgb: string; c256: number }> = { dark: { rgb: "236;234;228", c256: 255 }, light: { rgb: "20;20;20", c256: 234 } };
const GOLD: Record<Theme, { rgb: string; c256: number }> = { dark: { rgb: "201;161;74", c256: 178 }, light: { rgb: "154;116;36", c256: 136 } };

/** A colour scheme's ink and stop: its strongest text and its accent (pure and classic keep INK and GOLD). */
function schemeMark(scheme: string, theme: Theme): [{ rgb: string; c256: number }, { rgb: string; c256: number }] {
  if (scheme === "pure" || scheme === "classic") return [INK[theme], GOLD[theme]];
  const t = createTheme(theme, 3, scheme);
  const c = (hex: string) => ({ rgb: [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(";"), c256: nearest256(hex) });
  return [c(t.hex("strong")), c(t.hex("accent"))];
}

/** Roughly the terminal's background, which the shadow fades toward. */
const BACKDROP: Record<Theme, [number, number, number]> = { dark: [12, 12, 12], light: [250, 249, 246] };
/** How far the shadow fades from the ink toward the background. */
const SHADE = 0.72;

type Rgb = [number, number, number];
type Cell = { painted: string; shown: number };

/**
 * The wordmark, painted: ink with a gold full stop (or the scheme's ink and accent), lifted by a soft shadow one
 * half block down and one column right, which adds a row. Plain when there is no colour: the three glyph rows.
 */
export function markRows(theme: Theme, mode: ColorMode, scheme = "pure"): Cell[] {
  if (mode === "none") return WORDMARK.map((l) => ({ painted: l, shown: l.length }));
  const [ink, gold] = schemeMark(scheme, theme).map((c) => c.rgb.split(";").map(Number) as Rgb);
  const fade = (c: Rgb): Rgb => c.map((v, k) => Math.round(v + (BACKDROP[theme][k] - v) * SHADE)) as Rgb;
  const half: Record<string, [number, number]> = { "█": [1, 1], "▀": [1, 0], "▄": [0, 1] };
  const face = (x: number, y: number) => (half[WORDMARK[y >> 1]?.[x] ?? ""] ?? [0, 0])[y & 1] === 1;
  const colour = (x: number) => (x >= STOP ? gold : ink);
  const pixel = (x: number, y: number): Rgb | undefined => (face(x, y) ? colour(x) : face(x - 1, y - 1) ? fade(colour(x - 1)) : undefined);
  const hex = (c: Rgb) => "#" + c.map((v) => v.toString(16).padStart(2, "0")).join("");
  const code = (c: Rgb, layer: 38 | 48) => (mode === "256" ? `\x1b[${layer};5;${nearest256(hex(c))}m` : `\x1b[${layer};2;${c.join(";")}m`);
  const rows: Cell[] = [];
  for (let r = 0; r <= WORDMARK.length; r++) {
    let painted = "";
    let shown = 0;
    let fg = "";
    let bg = "";
    const pen = (f: string, b: string) => {
      if (f && f !== fg) painted += fg = f;
      if (b !== bg) painted += (bg = b) || "\x1b[49m";
    };
    for (let x = 0; x <= MARK_WIDTH; x++) {
      const [top, bottom] = [pixel(x, 2 * r), pixel(x, 2 * r + 1)];
      if (top || bottom) shown = x + 1;
      if (!top && !bottom) pen("", ""), (painted += " ");
      else if (top && bottom && top.join() === bottom.join()) pen(code(top, 38), ""), (painted += "█");
      else if (top && bottom) pen(code(top, 38), code(bottom, 48)), (painted += "▀");
      else if (top) pen(code(top, 38), ""), (painted += "▀");
      else if (bottom) pen(code(bottom, 38), ""), (painted += "▄");
    }
    painted = painted.replace(/ +$/, "");
    rows.push({ painted: painted + (bg ? "\x1b[49m" : "") + "\x1b[39m", shown });
  }
  return rows;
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

/** Fit `s` in `width` cells, marking a cut with "…" at the end, or in the middle (paths keep both ends). */
export function elide(s: string, width: number, where: "end" | "middle" = "end"): string {
  if (stringWidth(s) <= width) return s;
  if (width < 1) return "";
  const chars = graphemes(s);
  const take = (from: string[], room: number) => {
    const kept: string[] = [];
    for (const ch of from) {
      if (room < stringWidth(ch)) break;
      kept.push(ch);
      room -= stringWidth(ch);
    }
    return kept;
  };
  if (where === "end") return take(chars, width - 1).join("") + "…";
  const tailRoom = Math.floor((width - 1) / 2);
  const tail = take([...chars].reverse(), tailRoom).reverse();
  return take(chars, width - 1 - stringWidth(tail.join(""))).join("") + "…" + tail.join("");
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
  const text = elide(l.text, Math.max(1, room - stringWidth(note)), l.elide);
  const rest = elide(note, room - stringWidth(text));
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
  /** The colour scheme, for the wordmark. */
  scheme?: string;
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
  return [];
}

/** A hint: a key or command and what it does, or (no key) a suggestion in words. */
export interface Tip {
  key?: string;
  text: string;
}

/** What the card shows beside (or under) the session info. */
export interface CardExtras {
  tips?: Tip[];
  /** The tips' heading: "Getting started" or "Shortcuts". */
  tipsTitle?: string;
  /** This folder's latest sessions, newest first. */
  recent?: { title: string; when: string }[];
}

const MARK_GAP = 4;
const PANE_MIN = 28;
/** A pane's margin on each side, and the longest a recent session's title gets before it is cut. */
const MARGIN = 2;
const TITLE_MAX = 36;
/** The most a path line (one that may be cut in the middle) asks of the left pane. */
const PATH_MAX = 40;

/** A heading in the card: bold, in the scheme's accent (the wordmark's gold). */
function heading(s: string, screen: Screen, paint: Paint): string {
  if (screen.color === "none") return paint.bold(s);
  const [, accent] = schemeMark(screen.scheme ?? "pure", screen.theme);
  return paint.bold(screen.color === "256" ? `\x1b[38;5;${accent.c256}m${s}\x1b[39m` : `\x1b[38;2;${accent.rgb}m${s}\x1b[39m`);
}

/**
 * The card, two panes of one width, sized to what they hold: the wordmark with the session info under it,
 * centred, on the left; tips and recent sessions on the right. Undefined when there is nothing for the right
 * pane or the window is too narrow for both.
 */
function balancedCard(info: InfoLine[], screen: Screen, paint: Paint, extras: CardExtras): string[] | undefined {
  const plain: Paint = { bold: (x) => x, gray: (x) => x, yellow: (x) => x };
  const tips = extras.tips ?? [];
  const recent = (extras.recent ?? []).slice(0, 3);
  if (!tips.length && !recent.length) return;
  const lines = info.filter((l) => l.text || l.note).map((l) => ({ ...l, label: undefined }));
  const shown = (l: InfoLine) => stringWidth(infoLine(l, 1000, plain));
  const mark = markRows(screen.theme, screen.color, screen.scheme);
  const keys = tips.filter((t) => t.key);
  const keyWidth = keys.length ? Math.max(...keys.map((t) => stringWidth(t.key!))) + 3 : 0;
  const tipWidth = (t: Tip) => (t.key ? keyWidth : 0) + stringWidth(t.text);
  const title = extras.tipsTitle ?? "Tips";
  const recentWidth = Math.max(0, ...recent.map((r) => Math.min(TITLE_MAX, stringWidth(r.title)) + 2 + stringWidth(r.when)));
  const leftNeed = Math.max(MARK_WIDTH + 1, ...lines.map((l) => (l.elide ? Math.min(PATH_MAX, shown(l)) : shown(l)))) + 2 * MARGIN;
  const rightNeed = Math.max(stringWidth(title), ...tips.map(tipWidth), recentWidth, 6) + 2 * MARGIN;
  const room = Math.floor((screen.columns - 1 - 3) / 2); // the widest a pane can be: the window less three borders, halved
  const pane = Math.min(Math.max(leftNeed, rightNeed), room);
  if (pane < leftNeed || pane < keyWidth + 2 * MARGIN + 12) return;
  const inner = pane - 2 * MARGIN;

  type Cell = { painted: string; shown: number };
  const centred = (c: Cell): Cell => {
    const left = Math.max(0, Math.floor((pane - c.shown) / 2));
    return { painted: " ".repeat(left) + c.painted, shown: left + c.shown };
  };
  // The wordmark and the yellow warnings (which keep their own indents) are centred as blocks.
  const block = (cells: Cell[]) => {
    const pad = Math.max(0, Math.floor((pane - Math.max(0, ...cells.map((c) => c.shown))) / 2));
    return cells.map((c) => ({ painted: " ".repeat(pad) + c.painted, shown: pad + c.shown }));
  };
  const warn = lines.filter((l) => l.tone === "warn");
  const warnWidth = Math.max(0, ...warn.map(shown));
  const left: Cell[] = [
    ...block(mark),
    { painted: "", shown: 0 },
    ...lines.map((l) => {
      const c = { painted: infoLine(l, inner, paint), shown: Math.min(inner, shown(l)) };
      if (l.tone !== "warn") return centred(c);
      const pad = Math.max(0, Math.floor((pane - warnWidth) / 2));
      return { painted: " ".repeat(pad) + c.painted, shown: pad + c.shown };
    }),
  ];
  const right: Cell[] = [];
  const at = (painted: string, w: number): Cell => ({ painted: " ".repeat(MARGIN) + painted, shown: MARGIN + w });
  if (tips.length) {
    right.push(at(heading(title, screen, paint), stringWidth(title)));
    for (const t of tips) {
      const key = t.key ? t.key.padEnd(keyWidth) : "";
      const text = elide(t.text, Math.max(1, inner - key.length));
      right.push(at(key + (key ? paint.gray(text) : text), key.length + stringWidth(text)));
    }
  }
  if (tips.length && recent.length) right.push(at(paint.gray("─".repeat(inner)), inner));
  if (recent.length) {
    right.push(at(heading("Recent", screen, paint), 6));
    for (const r of recent) {
      const title = elide(r.title, Math.max(4, inner - 2 - stringWidth(r.when)));
      const gap = Math.max(2, inner - stringWidth(title) - stringWidth(r.when));
      right.push(at(title + " ".repeat(gap) + paint.gray(r.when), stringWidth(title) + gap + stringWidth(r.when)));
    }
  }
  const blank: Cell = { painted: "", shown: 0 };
  const rows = Math.max(left.length, right.length);
  const top = (n: number, all: Cell[]) => Math.floor((rows - all.length) / 2) <= n && n - Math.floor((rows - all.length) / 2) < all.length;
  const pick = (all: Cell[], n: number) => (top(n, all) ? all[n - Math.floor((rows - all.length) / 2)] : blank);
  const fill = (c: Cell) => c.painted + " ".repeat(Math.max(0, pane - c.shown));
  const bar = paint.gray("│");
  const out = [paint.gray("╭" + "─".repeat(pane * 2 + 1) + "╮"), bar + " ".repeat(pane) + bar + " ".repeat(pane) + bar];
  for (let n = 0; n < rows; n++) out.push(bar + fill(pick(left, n)) + bar + fill(pick(right, n)) + bar);
  out.push(bar + " ".repeat(pane) + bar + " ".repeat(pane) + bar, paint.gray("╰" + "─".repeat(pane * 2 + 1) + "╯"));
  return out;
}

/**
 * The card. Wide enough, two balanced panes (balancedCard). Narrower, one pane as wide as the window: the info
 * beside the wordmark (or under it), then tips and recent sessions under them.
 */
export function cardLines(info: InfoLine[], screen: Screen, paint: Paint, extras: CardExtras = {}): string[] {
  const balanced = balancedCard(info, screen, paint, extras);
  if (balanced) return balanced;
  const plain: Paint = { bold: (x) => x, gray: (x) => x, yellow: (x) => x };
  const width = Math.max(1, screen.columns - 1 - 6); // the content: the window less the borders and two columns of padding a side
  const inner = width + 4;
  const row = (painted: string, shown: number) => paint.gray("│") + "  " + painted + " ".repeat(Math.max(0, width - shown)) + "  " + paint.gray("│");
  const text = (l: InfoLine, room: number) => {
    const line = { ...l, label: undefined };
    return { painted: infoLine(line, room, paint), shown: stringWidth(infoLine(line, room, plain)) };
  };
  const lines = info.filter((l) => l.text || l.note);
  const tips = (extras.tips ?? []).map((t) => (t.key ? `${t.key} ${t.text}` : t.text));
  const recent = (extras.recent ?? []).slice(0, 3);
  const cell = (painted: string, shown: number): Cell => ({ painted, shown });

  /** The wordmark with the info beside it, in `w` columns. */
  const mark = markRows(screen.theme, screen.color, screen.scheme);
  const markAndInfo = (w: number): Cell[] =>
    Array.from({ length: Math.max(mark.length, lines.length) }, (_, i) => {
      const m = mark[i] ?? cell("", 0);
      const t = lines[i] ? text(lines[i], w - MARK_WIDTH - MARK_GAP) : cell("", 0);
      return cell(m.painted + " ".repeat(MARK_WIDTH + MARK_GAP - m.shown) + t.painted, MARK_WIDTH + MARK_GAP + t.shown);
    });

  const out = [paint.gray("╭" + "─".repeat(inner) + "╮"), row("", 0)];
  {
    // One pane.
    if (width - MARK_WIDTH - MARK_GAP >= PANE_MIN) for (const c of markAndInfo(width)) out.push(row(c.painted, c.shown));
    else {
      for (const m of mark) out.push(row(m.painted, m.shown));
      out.push(row("", 0));
      for (const l of lines) {
        const t = text(l, width);
        out.push(row(t.painted, t.shown));
      }
    }
    const label = (name: string) => name.padEnd(8);
    if (tips.length || recent.length) out.push(row("", 0));
    if (tips.length) {
      const t = elide(tips.join(" · "), width - 8);
      out.push(row(paint.gray(label("Tips")) + t, 8 + stringWidth(t)));
    }
    recent.forEach((r, i) => {
      const when = " · " + r.when;
      const title = elide(r.title, Math.max(4, width - 8 - stringWidth(when)));
      out.push(row(paint.gray(label(i === 0 ? "Recent" : "")) + title + paint.gray(when), 8 + stringWidth(title + when)));
    });
  }
  out.push(row("", 0), paint.gray("╰" + "─".repeat(inner) + "╯"));
  return out;
}

/**
 * The start screen as lines. With a portrait, the info sits to its right, vertically centred. In one line,
 * the first info line (the title), the first labelled one (the model) and the cwd, then any warnings.
 */
export function bannerLines(info: InfoLine[], screen: Screen, paint: Paint, extras: CardExtras = {}): string[] {
  const layout = chooseLayout(screen.columns, screen.rows, screen.setting);
  if (layout.kind === "card") return cardLines(info, screen, paint, extras);
  const art = portrait(layout);
  if (!art.length) {
    const cwd = info.find((l) => l.label === "cwd");
    const model = info.find((l) => l.label && l.label !== "cwd");
    const width = screen.columns - 1;
    const title = elide(info[0]?.text ?? "", width);
    let rest = model ? ` · ${model.text}` : "";
    const room = width - stringWidth(title + rest) - 3;
    if (cwd && room >= 12) rest += ` · ${elide(cwd.text, room, "middle")}`;
    const header = paint.bold(title) + paint.gray(elide(rest, width - stringWidth(title)));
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
  out.write(
    portrait({ kind: "full" })
      .map((l) => shade(l, theme, out.isTTY ? color : "none"))
      .join("\n") + "\n",
  );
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
/**
 * Print the start screen. With `live` (the TUI), when it is the card, it is not printed but returned: the TUI
 * draws it at the top of its live region, laid out again for each window size, until the first output.
 */
export async function printBanner(
  info: InfoLine[],
  paint: Paint,
  extras: CardExtras = {},
  live = false,
  scheme?: string,
  /** The background setting (PURE_THEME, then config): dark or light wins over asking the terminal. */
  background?: string,
): Promise<((columns: number, rows: number) => string[]) | undefined> {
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
      theme: color === "none" ? "dark" : background === "dark" || background === "light" ? background : await detectTheme(),
      color,
      setting: env.PURE_NO_BANNER ? "off" : env.PURE_BANNER?.toLowerCase(),
      scheme,
    };
    if (live && chooseLayout(screen.columns, screen.rows, screen.setting).kind === "card")
      return (columns, rows) => bannerLines(info, { ...screen, columns, rows }, paint, extras);
    out.write(bannerLines(info, screen, paint, extras).join("\n") + "\n");
  } catch {
    out.write(info.map((l) => l.text).join("\n") + "\n");
  }
}
