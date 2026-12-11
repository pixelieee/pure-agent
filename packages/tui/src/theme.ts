// Colour roles and how they are drawn at each colour depth. Body text and the screen background are
// always the terminal's own; tokens mark roles (accent, muted, diff, syntax, mode badges), never
// decoration. Only the user band, diff tints and mode pills paint a background. A colour scheme
// (schemes.ts) redraws the token colours; TOKENS are the classic ones.
import { findScheme } from "./schemes.js";

/** 0 no colour, 1 sixteen colours, 2 the xterm 256 palette, 3 truecolor (the FORCE_COLOR levels). */
export type ColorLevel = 0 | 1 | 2 | 3;
export type ThemeName = "dark" | "light" | "ansi" | "none";

interface TokenSpec {
  dark: string;
  light: string;
  /** SGR foreground code (30–37, 90–97) for 16 colours and the `ansi` theme; null draws nothing. */
  ansi: number | null;
  /** What remains with NO_COLOR or theme `none`. */
  mono: "bold" | "dim" | null;
}

/**
 * The palette, from the capture study of other agents' TUIs (tui-capture FINDINGS §8; syntax and
 * plan-mode values from TUI spec §3.1), with the light muted and accent and the dark word tint
 * darkened to meet CONTRAST_RULES. Edit values here; nothing else hard-codes a colour. Tokens
 * ending in `Bg` are the only backgrounds; in 16 colours they draw no tint.
 */
export const TOKENS = {
  accent: { dark: "#7AB8FF", light: "#1E6BC9", ansi: 94, mono: "bold" },
  /** The user's own words on their band: a step brighter than body text (default fg in 16 colours). */
  strong: { dark: "#F2F2F2", light: "#1F2328", ansi: null, mono: null },
  muted: { dark: "#8A8A8A", light: "#656D77", ansi: 90, mono: "dim" },
  rule: { dark: "#3A3A3A", light: "#D0D7DE", ansi: 90, mono: "dim" },
  userBg: { dark: "#1E1E1E", light: "#EEF1F4", ansi: null, mono: null },
  success: { dark: "#5FD787", light: "#1A7F37", ansi: 32, mono: null },
  warning: { dark: "#E5C07B", light: "#9A6700", ansi: 33, mono: "bold" },
  error: { dark: "#FF6B6B", light: "#CF222E", ansi: 31, mono: "bold" },
  diffAdd: { dark: "#5FD787", light: "#1A7F37", ansi: 32, mono: null },
  diffAddBg: { dark: "#12261A", light: "#E6FFEC", ansi: null, mono: null },
  diffDel: { dark: "#FF6B6B", light: "#CF222E", ansi: 31, mono: null },
  diffDelBg: { dark: "#2D1517", light: "#FFEBE9", ansi: null, mono: null },
  /** The changed words of a one-for-one changed line, on a stronger tint. */
  diffAddWordBg: { dark: "#1A4126", light: "#ABF2BC", ansi: null, mono: null },
  diffDelWordBg: { dark: "#5C2328", light: "#FFCECB", ansi: null, mono: null },
  synKeyword: { dark: "#FF7B72", light: "#CF222E", ansi: 35, mono: null },
  synString: { dark: "#A5D6FF", light: "#0A3069", ansi: 32, mono: null },
  synNumber: { dark: "#79C0FF", light: "#0550AE", ansi: 34, mono: null },
  synComment: { dark: "#8A8A8A", light: "#656D77", ansi: 90, mono: null },
  synFunction: { dark: "#D2A8FF", light: "#8250DF", ansi: 35, mono: null },
  synType: { dark: "#FFA657", light: "#953800", ansi: 33, mono: null },
  modeAsk: { dark: "#8A8A8A", light: "#656D77", ansi: 90, mono: null },
  /** Non-default modes are pills: the mode's colour on its own tint (just the colour in 16 colours). */
  modeEdits: { dark: "#5FD787", light: "#116329", ansi: 32, mono: null },
  modeEditsBg: { dark: "#15301F", light: "#DAFBE1", ansi: null, mono: null },
  modePlan: { dark: "#C3A6FF", light: "#7A45D6", ansi: 35, mono: null },
  modePlanBg: { dark: "#2A2342", light: "#F0E7FF", ansi: null, mono: null },
  modeAuto: { dark: "#E5C07B", light: "#7D5300", ansi: 33, mono: "bold" },
  modeAutoBg: { dark: "#3A2F14", light: "#FFF3C4", ansi: null, mono: null },
} satisfies Record<string, TokenSpec>;
export type Token = keyof typeof TOKENS;
/** The tokens that may paint a background. */
export type BgToken = Extract<Token, `${string}Bg`>;

type Env = Record<string, string | undefined>;

/**
 * Colour depth from the environment: NO_COLOR, then FORCE_COLOR=0..3, then not a TTY or TERM=dumb,
 * then COLORTERM=truecolor|24bit or Windows Terminal, then TERM=*256color, else 16 colours.
 */
export function detectColorLevel(env: Env, isTTY: boolean): ColorLevel {
  if (env.NO_COLOR) return 0;
  const force = env.FORCE_COLOR;
  if (force !== undefined) {
    if (force === "" || force === "true") return 1;
    if (force === "false") return 0;
    const n = Number(force);
    if (Number.isInteger(n) && n >= 0) return Math.min(n, 3) as ColorLevel;
  }
  if (!isTTY || env.TERM === "dumb") return 0;
  if (/^(truecolor|24bit)$/i.test(env.COLORTERM ?? "") || env.WT_SESSION) return 3;
  if (/256(colou?r)?$/i.test(env.TERM ?? "")) return 2;
  return 1;
}

const rgb = (hex: string) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));
const CUBE = [0, 95, 135, 175, 215, 255];

/** Nearest entry of the xterm 256-colour palette (6×6×6 cube or grey ramp) to a #RRGGBB colour. */
export function nearest256(hex: string): number {
  const c = rgb(hex);
  const idx = c.map((v) => CUBE.reduce((best, x, i) => (Math.abs(x - v) < Math.abs(CUBE[best] - v) ? i : best), 0));
  const dist = (o: number[]) => o.reduce((s, v, i) => s + (v - c[i]) ** 2, 0);
  const grey = Math.max(0, Math.min(23, Math.round(((c[0] + c[1] + c[2]) / 3 - 8) / 10)));
  const g = 8 + grey * 10;
  return dist([g, g, g]) < dist(idx.map((i) => CUBE[i])) ? 232 + grey : 16 + idx[0] * 36 + idx[1] * 6 + idx[2];
}

/** WCAG 2 relative luminance of a #RRGGBB colour. */
function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2 contrast ratio of two #RRGGBB colours, 1 to 21. */
export function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/**
 * Where each text colour is drawn, and the contrast it must reach there (TUI spec v2 C.8): body text
 * 7:1, everything else that is read 4.5:1, on the typical backgrounds of each theme (Campbell and
 * VS Code dark, plain and off-white light), the user band and the diff tints. `fg` stands for the
 * terminal's default foreground, at the Campbell / One Half Light values.
 */
export const CONTRAST_RULES: { theme: "dark" | "light"; fg: (Token | "fg")[]; on: (BgToken | string)[]; min: number }[] = (() => {
  const read: Token[] = [
    "accent",
    "muted",
    "success",
    "warning",
    "error",
    "diffAdd",
    "diffDel",
    "synKeyword",
    "synString",
    "synNumber",
    "synComment",
    "synFunction",
    "synType",
    "modeAsk",
    "modeEdits",
    "modePlan",
    "modeAuto",
  ];
  return (["dark", "light"] as const).flatMap((theme) => {
    const screen = theme === "dark" ? ["#0C0C0C", "#1E1E1E"] : ["#FFFFFF", "#FAFAFA"];
    return [
      { theme, fg: ["fg", "strong"], on: screen, min: 7 },
      { theme, fg: read, on: screen, min: 4.5 },
      { theme, fg: ["strong"], on: ["userBg"], min: 7 },
      { theme, fg: ["accent", "muted"], on: ["userBg"], min: 4.5 },
      { theme, fg: ["fg"], on: ["diffAddBg", "diffDelBg", "diffAddWordBg", "diffDelWordBg"], min: 7 },
      { theme, fg: ["diffAdd"], on: ["diffAddBg"], min: 4.5 },
      { theme, fg: ["diffDel"], on: ["diffDelBg"], min: 4.5 },
      { theme, fg: ["modeEdits"], on: ["modeEditsBg"], min: 4.5 },
      { theme, fg: ["modePlan"], on: ["modePlanBg"], min: 4.5 },
      { theme, fg: ["modeAuto"], on: ["modeAutoBg"], min: 4.5 },
    ];
  });
})();

/** Every pair of CONTRAST_RULES with its ratio, worst first. */
export function contrastReport(): { theme: string; fg: string; on: string; ratio: number; min: number }[] {
  const hex = (theme: "dark" | "light", t: string) =>
    t.startsWith("#") ? t : t === "fg" ? (theme === "dark" ? "#CCCCCC" : "#383A42") : (TOKENS[t as Token] as TokenSpec)[theme];
  return CONTRAST_RULES.flatMap(({ theme, fg, on, min }) =>
    fg.flatMap((f) => on.map((b) => ({ theme, fg: f, on: b, ratio: contrast(hex(theme, f), hex(theme, b)), min }))),
  ).sort((a, b) => a.ratio / a.min - b.ratio / b.min);
}

const wrap = (open: string, close: string) => (s: string) => `\x1b[${open}m${s}\x1b[${close}m`;
const MONO = { bold: wrap("1", "22"), dim: wrap("2", "22") };

export type Theme = ReturnType<typeof createTheme>;

/** `scheme` names a colour scheme (schemes.ts); without one, or an unknown one, the classic TOKENS. */
export function createTheme(name: ThemeName, level: ColorLevel, scheme?: string) {
  const colour = name !== "none" && level > 0;
  const s = findScheme(scheme) ?? findScheme("classic")!;
  /** A token's colour in this scheme, on this background. */
  const hexOf = (t: Token): string => (name === "light" ? (s.light?.[t] ?? TOKENS[t].light) : (s.dark[t] ?? TOKENS[t].dark));
  const code = (t: Token, layer: 0 | 10): string | null => {
    const spec: TokenSpec = TOKENS[t];
    if (name === "ansi" || level === 1) return spec.ansi === null ? null : String(spec.ansi + layer);
    const hex = hexOf(t);
    if (level === 2) return `${38 + layer};5;${nearest256(hex)}`;
    return `${38 + layer};2;${rgb(hex).join(";")}`;
  };
  return {
    name: (colour ? name : "none") as ThemeName,
    level: (colour ? level : 0) as ColorLevel,
    scheme: s.name,
    /** A token's #RRGGBB in this scheme and background (for colours drawn outside `fg`, such as the wordmark). */
    hex: hexOf,
    /** Text in a token's colour (its `mono` attribute when colour is off). */
    fg(t: Token, s: string): string {
      const mono: TokenSpec["mono"] = TOKENS[t].mono;
      const c = colour ? code(t, 0) : null;
      return c ? `\x1b[${c}m${s}\x1b[39m` : !colour && mono ? MONO[mono](s) : s;
    },
    /** Text on a token's background; plain when the depth or theme has no tint. */
    bg(t: BgToken, s: string): string {
      const c = colour ? code(t, 10) : null;
      return c ? `\x1b[${c}m${s}\x1b[49m` : s;
    },
    bold: MONO.bold,
    dim: MONO.dim,
    italic: wrap("3", "23"),
    underline: wrap("4", "24"),
    inverse: wrap("7", "27"),
  };
}

/** Light or dark from an OSC 11 reply (`ESC ] 11 ; rgb:RRRR/GGGG/BBBB BEL`), by relative luminance. */
export function parseOsc11(reply: string): "dark" | "light" | undefined {
  const m = /\]11;rgba?:([0-9a-f]{1,4})\/([0-9a-f]{1,4})\/([0-9a-f]{1,4})/i.exec(reply);
  if (!m) return undefined;
  const [r, g, b] = m.slice(1, 4).map((h) => parseInt(h, 16) / (16 ** h.length - 1));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b < 0.5 ? "dark" : "light";
}

/**
 * The theme to use: an explicit setting wins; otherwise the terminal background (from `parseOsc11`,
 * when the caller could ask), then COLORFGBG (`15;0` = light text on black), else dark.
 */
export function pickTheme(setting: ThemeName | "auto" | undefined, env: Env, background?: "dark" | "light"): ThemeName {
  if (setting && setting !== "auto") return setting;
  if (background) return background;
  const bg = Number(env.COLORFGBG?.split(";").at(-1));
  if (env.COLORFGBG && Number.isInteger(bg)) return bg === 7 || (bg >= 9 && bg <= 15) ? "light" : "dark";
  return "dark";
}
