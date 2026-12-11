// The status line under the input, and the `?` shortcuts sheet. Hints are a bold key and a muted
// verb joined by ` · `; on the right the session: mode, model, effort, context, tokens, cost.
import type { Look } from "./blocks.js";
import { duration } from "./blocks.js";
import { fit } from "./layout.js";
import type { BgToken, Token } from "./theme.js";
import { stringWidth } from "./width.js";

/** Permission modes, in Shift+Tab order. */
export const MODES = ["ask", "accept-edits", "plan", "auto"] as const;
export type Mode = (typeof MODES)[number];

const MODE_TOKEN: Record<Mode, Token> = { ask: "modeAsk", "accept-edits": "modeEdits", plan: "modePlan", auto: "modeAuto" };
const MODE_BG: Partial<Record<Mode, BgToken>> = { "accept-edits": "modeEditsBg", plan: "modePlanBg", auto: "modeAutoBg" };

/**
 * The mode: `ask` (the default) as a muted word; the others as a small pill, the mode's colour on its
 * tint (green accept-edits, violet plan, amber auto). Where the theme has no tint, just the coloured word.
 */
export function modeLabel(mode: Mode, { theme: t }: Look): string {
  const bg = MODE_BG[mode];
  const pill = bg && t.bg(bg, " ") !== " ";
  return pill ? t.bg(bg, t.fg(MODE_TOKEN[mode], ` ${mode} `)) : t.fg(MODE_TOKEN[mode], mode);
}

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
  /** Key hints for the left, longest first; the first that fits beside the mode is shown. */
  keys?: [string, string][][];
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
  const variants = (s.keys ?? [[["?", "for shortcuts"]]]).map((k) => hints(k, look));
  const room = width - 2 - stringWidth(modeLabel(s.mode, look));
  const left = s.notice ? t.fg("muted", s.notice) : (variants.find((v) => stringWidth(v) <= room) ?? variants.at(-1)!);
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

/**
 * Keys while a task runs, longest first. `legacy`: the terminal cannot tell Ctrl+Enter from Enter,
 * so Tab steers and Esc then Enter interrupts and sends (Enter queues; the queue starts once the
 * interrupted task ends).
 */
export function busyKeys(legacy = false): [string, string][][] {
  const stop: [string, string] = ["esc", "stop"];
  if (legacy) return [[["enter", "queue"], ["tab", "steer"], stop, ["esc enter", "interrupt & send"]], [["enter", "queue"], ["tab", "steer"], stop]];
  return [
    [["enter", "queue"], ["ctrl+enter", "steer"], ["ctrl+shift+enter", "interrupt & send"], stop],
    [["enter", "queue"], ["ctrl+enter", "steer"], ["ctrl+shift+enter", "interrupt"], stop],
    [["enter", "queue"], ["ctrl+enter", "steer"], stop],
  ];
}

/** The `?` sheet; `legacy` as for busyKeys. */
export function shortcuts(legacy = false): [string, string][] {
  return [
    ["enter", "send · queue if busy"],
    ...(legacy
      ? ([["tab", "steer if busy"], ["esc enter", "interrupt & send"], ["alt+enter", "newline"]] as [string, string][])
      : ([["ctrl+enter", "steer if busy (or tab)"], ["ctrl+shift+enter", "interrupt & send"], ["shift+enter", "newline"]] as [string, string][])),
    ["ctrl+j", "newline"],
    ["esc", "interrupt"],
    ["↑", "history · edit queued"],
    ["/", "commands"],
    ["shift+tab", "cycle mode"],
    ["alt+m", "cycle mode"],
    ["alt+e", "effort"],
    ["ctrl+o", "expand output"],
    ["ctrl+c", "clear · twice to exit"],
    ["ctrl+l", "redraw"],
    ["ctrl+d", "exit"],
  ];
}
export const SHORTCUTS = shortcuts();

/** The shortcuts sheet: key and action pairs, column by column, in as many columns (up to 3) as fit. */
export function shortcutsSheet(width: number, look: Look, pairs = SHORTCUTS): string[] {
  const { theme: t } = look;
  for (let cols = Math.min(3, pairs.length); ; cols--) {
    const per = Math.ceil(pairs.length / cols);
    const groups = Array.from({ length: cols }, (_, c) => pairs.slice(c * per, (c + 1) * per)).filter((x) => x.length);
    const keyW = groups.map((p) => Math.max(...p.map(([k]) => stringWidth(k))) + 2);
    const verbW = groups.map((p) => Math.max(...p.map(([, v]) => stringWidth(v))));
    if (cols > 1 && 2 + keyW.reduce((a, b) => a + b) + verbW.reduce((a, b) => a + b) + 3 * (groups.length - 1) > width) continue;
    return Array.from({ length: per }, (_, r) =>
      "  " + groups.map((p, c) => (p[r] ? t.bold(fit(p[r][0], keyW[c])) + (c < groups.length - 1 ? fit(t.fg("muted", p[r][1]), verbW[c] + 3) : t.fg("muted", p[r][1])) : " ".repeat(keyW[c] + verbW[c] + 3))).join("").trimEnd(),
    );
  }
}

export interface PhaseInfo {
  /** `Sending`, `Thinking`, `Writing`, `Running shell`, `Waiting for approval`. */
  verb: string;
  /** Since the task started. */
  ms: number;
  /** Output tokens so far. */
  tokens?: number;
  frame: number;
  /** Nothing moves until the user answers: a still bullet, no shimmer. */
  waiting?: boolean;
  /** Paint the verb (the shimmer); plain when absent. */
  paint?: (verb: string) => string;
}

/** The row above the input while a task runs: `⠹ Thinking 4s · ↓ 312 tokens`. */
export function phaseLine(p: PhaseInfo, look: Look): string {
  const { theme: t, glyphs: g } = look;
  const mark = p.waiting ? t.fg("warning", g.tool) : t.fg("accent", g.spinner[p.frame % g.spinner.length]);
  const verb = p.waiting || !p.paint ? p.verb : p.paint(p.verb);
  const tokens = p.tokens ? t.fg("muted", ` ${g.separator} ↓ ${tokenCount(p.tokens)} tokens`) : "";
  return `${mark} ${verb} ${t.fg("muted", duration(p.ms, false))}${tokens}`;
}
