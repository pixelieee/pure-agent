// The pickers built on `Picker`: models (grouped by provider and family, with the context window and
// an inline effort row), effort on its own, and sessions to resume. Each returns values; the app
// applies them.
import { safe, type Look } from "./blocks.js";
import { keyId, type InputEvent } from "./keys.js";
import { spread } from "./layout.js";
import { Picker, type PickerItem, type PickerResult } from "./picker.js";
import { hints } from "./status.js";

/** A model as the picker shows it; core's `ModelInfo` has this shape. */
export interface ModelChoice {
  id: string;
  provider: string;
  name?: string;
  family?: string;
  contextWindow?: number;
  efforts?: string[];
  /** The heading over its provider's models. Default: the provider's name. */
  group?: string;
}

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"];
/** Every level, least first, for ranking (some models also take `minimal`). */
const SCALE = ["minimal", ...EFFORTS];

/** `200k`, `1M`, `128k`; empty when unknown. */
export function contextLabel(tokens?: number): string {
  if (!tokens) return "";
  return tokens >= 1e6 ? `${+(tokens / 1e6).toFixed(1)}M` : `${Math.round(tokens / 1000)}k`;
}

/** `low–max` (or `minimal–max`) for a run of the standard levels, else the levels joined with `/`. */
function effortSpan(levels: string[] = []): string {
  const i = SCALE.indexOf(levels[0]);
  const run = levels.length > 2 && i >= 0 && levels.every((l, k) => SCALE[i + k] === l);
  return run ? `${levels[0]}–${levels.at(-1)}` : levels.join("/");
}

/**
 * Rows for a model list: grouped by provider and family; the name is the description, and the
 * context window and efforts are the aside, so a narrow terminal cuts the name before them.
 */
/** How a provider is named over its models in the picker. */
const PROVIDER_LABELS: Record<string, string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  "openai-compatible": "OpenAI-compatible",
};
export const providerLabel = (name: string): string => PROVIDER_LABELS[name] ?? name;

/** One group per provider, in the order they come; inside it, each family's models together. */
export function modelItems(models: ModelChoice[], current?: string): PickerItem<ModelChoice>[] {
  const providers = [...new Set(models.map((m) => m.provider))];
  const families = [...new Set(models.map((m) => `${m.provider}\0${m.family ?? ""}`))];
  const sorted = [...models].sort(
    (a, b) =>
      providers.indexOf(a.provider) - providers.indexOf(b.provider) ||
      families.indexOf(`${a.provider}\0${a.family ?? ""}`) - families.indexOf(`${b.provider}\0${b.family ?? ""}`),
  );
  const group = (m: ModelChoice) => safe(m.group ?? providerLabel(m.provider));
  const cols = sorted.map((m) => [
    safe(m.name ?? m.family ?? ""),
    m.contextWindow ? `${contextLabel(m.contextWindow)} ctx` : "",
    effortSpan(m.efforts),
  ]);
  const ctxW = Math.max(0, ...cols.map((r) => r[1].length));
  return sorted.map((m, i) => ({
    value: m,
    label: safe(m.id),
    description: cols[i][0] || undefined,
    aside: (ctxW ? [cols[i][1].padStart(ctxW), cols[i][2]] : [cols[i][2]]).join("  ").trimEnd() || undefined,
    current: m.id === current,
    group: group(m),
    search: `${m.id} ${m.name ?? ""} ${m.provider} ${m.family ?? ""}`,
  }));
}

/** A horizontal scale of effort levels, `low  medium [high] xhigh  max`, moved with ←/→. */
export class EffortRow {
  index = 0;
  constructor(
    public levels: string[] = EFFORTS,
    value?: string,
  ) {
    this.setLevels(levels, value ?? "high");
  }

  get value(): string | undefined {
    return this.levels[this.index];
  }

  /**
   * Change the levels on offer (another model). The level stays when the new list has it; else it
   * clamps down to the highest supported level below it, or the lowest one.
   */
  setLevels(levels: string[], value = this.value): void {
    this.levels = levels;
    const rank = SCALE.indexOf(value ?? "high");
    const at = levels.indexOf(value ?? "");
    let below = -1;
    levels.forEach((l, i) => SCALE.indexOf(l) <= rank && (below = i));
    this.index = at >= 0 ? at : Math.max(0, below);
  }

  /** ←/→ (and Ctrl+B/F); true when the key moved the level or was one of them. */
  key(id: string): boolean {
    const d = id === "left" || id === "ctrl+b" ? -1 : id === "right" || id === "ctrl+f" ? 1 : 0;
    if (!d) return false;
    this.index = Math.max(0, Math.min(this.levels.length - 1, this.index + d));
    return true;
  }

  render(width: number, { theme: t }: Look, label = "Effort", note = "higher is slower and costs more"): string {
    const head = "  " + (label ? t.fg("muted", label.padEnd(8)) : "");
    if (!this.levels.length) return head + t.fg("muted", "not offered for this model");
    const scale = this.levels.map((l, i) => (i === this.index ? t.bold(t.fg("accent", `[${l}]`)) : t.fg("muted", ` ${l} `))).join("");
    return spread(head + scale, t.fg("muted", note), width);
  }
}

export interface ModelPickerOptions {
  models: ModelChoice[];
  current?: string;
  /** Provider for free-text ids; default: the current model's provider, else the first listed model's. */
  provider?: string;
  effort?: string;
  /** Where the list came from, e.g. `from api.anthropic.com`. */
  note?: string;
  rows?: number;
  /** Offer `Use "<text>" as model id` for text that matches no model (endpoints without a model list). */
  freeText?: boolean;
}

/** The model picker with an inline effort row: ↑↓ choose the model, ←→ the effort, Enter returns both. */
export class ModelPicker {
  readonly picker: Picker<ModelChoice>;
  readonly effort: EffortRow;

  constructor(
    private readonly look: Look,
    opts: ModelPickerOptions,
  ) {
    const provider = opts.provider ?? opts.models.find((m) => m.id === opts.current)?.provider ?? opts.models[0]?.provider ?? "";
    this.picker = new Picker(look, {
      title: "Select model",
      note: opts.note,
      items: modelItems(opts.models, opts.current),
      rows: opts.rows,
      keys: [
        ["↑↓", "model"],
        ["←→", "effort"],
        ["enter", "choose"],
      ],
      empty: "no model matches",
      freeText: opts.freeText
        ? (q) => (/\s/.test(q) ? null : { value: { id: q, provider }, label: `Use "${safe(q)}" as model id`, group: "other" })
        : undefined,
    });
    this.effort = new EffortRow(this.levels(), opts.effort);
  }

  handle(e: InputEvent): PickerResult<{ model: ModelChoice; effort?: string }> {
    if (e.kind === "key" && this.effort.key(keyId(e))) return { kind: "handled" };
    const r = this.picker.handle(e);
    this.effort.setLevels(this.levels());
    if (r?.kind !== "select") return r;
    return { kind: "select", value: { model: r.value, ...(this.effort.value ? { effort: this.effort.value } : {}) } };
  }

  render(width: number): { lines: string[]; cursor?: { row: number; col: number } } {
    const { lines, cursor } = this.picker.render(width);
    lines.splice(-1, 0, "", this.effort.render(width, this.look));
    return { lines, cursor };
  }

  /** Levels of the highlighted model: what the API reported, else all of them. */
  private levels(): string[] {
    return this.picker.selected?.value.efforts ?? EFFORTS;
  }
}

/** The effort scale on its own (`/effort`): ←→ change, Enter returns the level. */
export class EffortPicker {
  readonly row: EffortRow;
  constructor(
    private readonly look: Look,
    private readonly model: string,
    levels: string[] = EFFORTS,
    current?: string,
    private readonly disabled?: string,
  ) {
    this.row = new EffortRow(levels, current);
  }

  handle(e: InputEvent): PickerResult<string> {
    if (e.kind !== "key") return null;
    const id = keyId(e);
    if (id === "escape") return { kind: "cancel" };
    if (this.disabled) return id === "enter" ? { kind: "cancel" } : null;
    if (id === "enter" && this.row.value) return { kind: "select", value: this.row.value };
    return this.row.key(id) ? { kind: "handled" } : null;
  }

  render(width: number): { lines: string[] } {
    const { theme: t } = this.look;
    const title = "  " + t.bold("Effort") + t.fg("muted", ` · ${safe(this.model)}`);
    const row = this.disabled ? "  " + t.fg("muted", this.disabled) : this.row.render(width, this.look, "");
    const keys: [string, string][] = this.disabled
      ? [["esc", "close"]]
      : [
          ["←→", "change"],
          ["enter", "apply"],
          ["esc", "cancel"],
        ];
    return { lines: [title, row, "  " + hints(keys, this.look)] };
  }
}

/** One setting in an OptionsPicker: a label and the values ←→ moves through. */
export interface OptionRow {
  key: string;
  label: string;
  values: string[];
  value: string;
  /** What the chosen value does, shown at the right. */
  notes?: Record<string, string>;
  /** How a value is shown, when not by its name. */
  labels?: Record<string, string>;
}

/** More values than this and a row shows only the chosen one, as ‹ value › n/N. */
const INLINE_VALUES = 4;

/** Settings with a few values each: ↑↓ choose the setting, ←→ its value, Enter returns them all. Like the effort row. */
export class OptionsPicker {
  index = 0;
  readonly rows: OptionRow[];
  constructor(
    private readonly look: Look,
    private readonly title: string,
    rows: OptionRow[],
    /** Called on every change of a value, before Enter: for settings shown at once. */
    private readonly changed?: (values: Record<string, string>) => void,
  ) {
    this.rows = rows.map((r) => ({ ...r, value: r.values.includes(r.value) ? r.value : r.values[0]! }));
  }

  get values(): Record<string, string> {
    return Object.fromEntries(this.rows.map((r) => [r.key, r.value]));
  }

  handle(e: InputEvent): PickerResult<Record<string, string>> {
    if (e.kind !== "key") return null;
    const id = keyId(e);
    if (id === "escape") return { kind: "cancel" };
    if (id === "enter") return { kind: "select", value: this.values };
    const dy = id === "up" || id === "ctrl+p" ? -1 : id === "down" || id === "ctrl+n" || id === "tab" ? 1 : 0;
    if (dy) return ((this.index = (this.index + dy + this.rows.length) % this.rows.length), { kind: "handled" });
    const dx = id === "left" || id === "ctrl+b" ? -1 : id === "right" || id === "ctrl+f" ? 1 : 0;
    if (!dx) return null;
    const r = this.rows[this.index]!;
    const n = r.values.length;
    const at = r.values.indexOf(r.value) + dx;
    // A long list wraps around; a short scale stops at its ends.
    const next = r.values[n > INLINE_VALUES ? (at + n) % n : Math.max(0, Math.min(n - 1, at))]!;
    if (next !== r.value) (r.value = next), this.changed?.(this.values);
    return { kind: "handled" };
  }

  render(width: number): { lines: string[] } {
    const { theme: t } = this.look;
    const pad = Math.max(...this.rows.map((r) => r.label.length)) + 2;
    const lines = ["  " + t.bold(this.title)];
    this.rows.forEach((r, i) => {
      const on = i === this.index;
      const label = (on ? r.label : t.fg("muted", r.label)) + " ".repeat(pad - r.label.length);
      const name = (v: string) => r.labels?.[v] ?? v;
      const scale =
        r.values.length > INLINE_VALUES
          ? (on ? t.fg("accent", "‹ ") : "  ") +
            t.bold(on ? t.fg("accent", name(r.value)) : name(r.value)) +
            (on ? t.fg("accent", " ›") + t.fg("muted", `  ${r.values.indexOf(r.value) + 1}/${r.values.length}`) : "")
          : r.values
              .map((v) => (v === r.value ? t.bold(on ? t.fg("accent", `[${name(v)}]`) : `[${name(v)}]`) : t.fg("muted", ` ${name(v)} `)))
              .join("");
      const note = on ? t.fg("muted", r.notes?.[r.value] ?? "") : "";
      lines.push(spread("  " + (on ? t.fg("accent", "❯ ") : "  ") + label + scale, note, width));
    });
    const keys: [string, string][] = [
      ["↑↓", "setting"],
      ["←→", "change"],
      ["enter", "apply"],
      ["esc", "cancel"],
    ];
    lines.push("  " + hints(keys, this.look));
    return { lines };
  }
}

/** A saved session as the resume picker shows it. */
export interface SessionChoice {
  id: string;
  title?: string;
  /** Last change, ms since the epoch. */
  updated: number;
  firstPrompt: string;
  turns?: number;
  model?: string;
}

/** `just now`, `5m ago`, `3h ago`, `2d ago`, then the date. */
export function age(then: number, now = Date.now()): string {
  const s = Math.max(0, (now - then) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  if (s < 30 * 86400) return `${Math.floor(s / 86400)}d ago`;
  return new Date(then).toISOString().slice(0, 10);
}

/** The resume picker: newest first; label is the title (else the first prompt), then age, id and prompt. */
export function sessionPicker(
  look: Look,
  sessions: SessionChoice[],
  opts: { current?: string; note?: string; rows?: number; now?: number } = {},
): Picker<string> {
  const line = (s: string) => safe(s.replace(/\s+/g, " ").trim());
  const items = [...sessions]
    .sort((a, b) => b.updated - a.updated)
    .map((s): PickerItem<string> => {
      const prompt = line(s.firstPrompt);
      const meta = [age(s.updated, opts.now), s.id.slice(0, 8), s.turns ? `${s.turns} turns` : "", s.title ? prompt : ""];
      return {
        value: s.id,
        label: s.title ? line(s.title) : prompt,
        description: meta.filter(Boolean).join(" · "),
        current: s.id === opts.current,
        search: `${s.id} ${s.title ?? ""} ${prompt}`,
      };
    });
  return new Picker(look, {
    title: "Resume a session",
    note: opts.note,
    items,
    rows: opts.rows,
    keys: [
      ["↑↓", "select"],
      ["enter", "resume"],
    ],
    empty: "no session matches",
  });
}
