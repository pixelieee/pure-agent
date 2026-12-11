// Symbols in two tiers: Unicode, and ASCII for consoles whose fonts or code pages lack box drawing
// and braille (conhost, the Linux VT, non-UTF-8 locales).

export type GlyphTier = "unicode" | "ascii";

/** [unicode, ascii] per role (tui-capture FINDINGS §8, TUI spec §3.2). No emoji. */
const TABLE = {
  prompt: ["❯", ">"],
  tool: ["●", "*"],
  result: ["⎿", "`-"],
  shell: ["!", "!"],
  ok: ["✓", "+"],
  error: ["✗", "x"],
  denied: ["⊘", "-"],
  thinking: ["∴", "~"],
  separator: ["·", "|"],
  queued: ["▸", ">"],
  followUp: ["↳", "->"],
  bullet: ["•", "-"],
  subBullet: ["◦", "*"],
  ellipsis: ["…", "..."],
  diffDel: ["−", "-"],
  topLeft: ["╭", "+"],
  topRight: ["╮", "+"],
  bottomLeft: ["╰", "+"],
  bottomRight: ["╯", "+"],
  horizontal: ["─", "-"],
  vertical: ["│", "|"],
  teeDown: ["┬", "+"],
  teeUp: ["┴", "+"],
  teeRight: ["├", "+"],
  teeLeft: ["┤", "+"],
  cross: ["┼", "+"],
} as const;

export type Glyphs = { -readonly [K in keyof typeof TABLE]: string } & {
  spinner: readonly string[];
  /** Milliseconds per spinner frame. */
  spinnerInterval: number;
};

export function glyphs(tier: GlyphTier): Glyphs {
  const i = tier === "ascii" ? 1 : 0;
  const out = Object.fromEntries(Object.entries(TABLE).map(([k, v]) => [k, v[i]])) as unknown as Glyphs;
  out.spinner = tier === "ascii" ? ["|", "/", "-", "\\"] : ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  out.spinnerInterval = tier === "ascii" ? 120 : 80;
  return out;
}

/**
 * `ui.glyphs = auto`: ASCII on conhost (Windows without Windows Terminal, a TERM_PROGRAM or ConEmu),
 * on the Linux console, and for a POSIX locale that names a charset other than UTF-8; else Unicode.
 * An unset locale counts as UTF-8, since terminals that start without one almost always are.
 */
export function detectGlyphs(env: Record<string, string | undefined>, platform: string): GlyphTier {
  if (platform === "win32") return env.WT_SESSION || env.TERM_PROGRAM || env.ConEmuANSI ? "unicode" : "ascii";
  if (env.TERM === "linux") return "ascii";
  const locale = env.LC_ALL || env.LC_CTYPE || env.LANG;
  if (locale && !/utf-?8/i.test(locale)) return "ascii";
  return "unicode";
}
