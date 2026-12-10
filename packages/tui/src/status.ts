// The status line under the input, and the `?` shortcuts sheet. Hints are a bold key and a muted
// verb joined by ` · `; on the right the session: mode, model, effort, context, tokens, cost.
import type { Look } from "./blocks.js";
import { duration } from "./blocks.js";
import { fit } from "./layout.js";
import type { Token } from "./theme.js";
import { stringWidth } from "./width.js";

/** Permission modes, in Shift+Tab order. */
export const MODES = ["ask", "accept-edits", "plan", "auto"] as const;
export type Mode = (typeof MODES)[number];

const MODE_TOKEN: Record<Mode, Token> = { ask: "modeAsk", "accept-edits": "modeEdits", plan: "modePlan", auto: "modeYolo" };

/** The mode word in its colour. */
export const modeLabel = (mode: Mode, { theme: t }: Look) => t.fg(MODE_TOKEN[mode], mode);

/** `14.3k`, `1.2M`. */
export function tokenCount(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1e6) return n < 1e5 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`;
  return `${(n / 1e6).toFixed(1)}M`;
}

export interface StatusInfo {
  mode: Mode;
  /** `provider/model` or the model alone. */
  model: string;
  effort?: string;
  /** Share of the context window in use, 0–100. */
  context?: number;
  /** Tokens used in the session. */
  tokens?: number;
  /** Dollars, only when a price is known. */
  cost?: number;
  /** A running task: elapsed ms and spinner frame. */
  busy?: { ms: number; frame: number };
  /** Replaces the left hint (e.g. `press ctrl+c again to exit`). */
  notice?: string;
}

/** Hint text: each `[key, verb]` as a bold key and a muted verb, joined by ` · `. */
export function hints(pairs: [string, string][], { theme: t, glyphs: g }: Look): string {
  return pairs.map(([k, v]) => `${t.bold(k)} ${t.fg("muted", v)}`).join(t.fg("muted", ` ${g.separator} `));
}

/**
 * One row: `? for shortcuts` or `⠹ Working 12s · esc to interrupt` on the left; on the right
 * `ask · ark/model · high · ctx 12% · 14.3k tok · $0.04`, items dropping from the right as the width shrinks.
 */
export function statusLine(s: StatusInfo, width: number, look: Look): string {
  const { theme: t, glyphs: g } = look;
  const left = s.notice
    ? t.fg("muted", s.notice)
    : s.busy
      ? `${t.fg("accent", g.spinner[s.busy.frame % g.spinner.length])} Working ${t.fg("muted", duration(s.busy.ms, false))}${t.fg("muted", ` ${g.separator} `)}${hints([["esc", "to interrupt"]], look)}`
      : hints([["?", "for shortcuts"]], look);
  const ctx = s.context === undefined ? "" : `ctx ${s.context > 0 && s.context < 1 ? "<1" : Math.round(s.context)}%`;
  const items = [
    modeLabel(s.mode, look),
    t.fg("muted", s.model),
    s.effort ? t.fg("muted", s.effort) : "",
    ctx ? t.fg(s.context! >= 85 ? "error" : s.context! >= 60 ? "warning" : "muted", ctx) : "",
    s.tokens ? t.fg("muted", `${tokenCount(s.tokens)} tok`) : "",
    s.cost !== undefined ? t.fg("muted", `$${s.cost < 0.01 && s.cost > 0 ? s.cost.toFixed(3) : s.cost.toFixed(2)}`) : "",
  ].filter(Boolean);
  const sep = t.fg("muted", ` ${g.separator} `);
  while (items.length > 1 && stringWidth(left) + 2 + stringWidth(items.join(sep)) > width) items.pop();
  const right = items.join(sep);
  const gap = width - stringWidth(left) - stringWidth(right);
  return gap >= 2 ? left + " ".repeat(gap) + right : fit(left, width);
}

/** The shortcuts sheet: key and action pairs in as many columns as fit. */
export const SHORTCUTS: [string, string][] = [
  ["enter", "send"],
  ["ctrl+j", "newline"],
  ["/", "commands"],
  ["shift+tab", "cycle mode"],
  ["alt+m", "cycle mode"],
  ["alt+e", "effort"],
  ["esc", "interrupt"],
  ["tab", "queue while working"],
  ["ctrl+c", "clear · twice to exit"],
  ["ctrl+o", "expand output"],
  ["↑ ↓", "history"],
  ["ctrl+l", "redraw"],
  ["ctrl+d", "exit"],
];

export function shortcutsSheet(width: number, look: Look, pairs = SHORTCUTS): string[] {
  const { theme: t } = look;
  const keyW = Math.max(...pairs.map(([k]) => stringWidth(k))) + 2;
  const cellW = keyW + Math.max(...pairs.map(([, v]) => stringWidth(v))) + 3;
  const cols = Math.max(1, Math.min(3, Math.floor((width - 2) / cellW)));
  const per = Math.ceil(pairs.length / cols);
  const rows: string[] = [];
  for (let r = 0; r < per; r++) {
    let row = "  ";
    for (let c = 0; c < cols; c++) {
      const p = pairs[c * per + r];
      if (p) row += t.bold(fit(p[0], keyW)) + (c < cols - 1 ? fit(t.fg("muted", p[1]), cellW - keyW) : t.fg("muted", p[1]));
    }
    rows.push(row);
  }
  return rows;
}
