// A picker in the live region: a bold title with a muted note on the right, a filter field, numbered
// rows with a description column and a muted `(current)` tag, optional group headings, overflow
// counters and a hint row. It returns the chosen value; the caller applies it.
import type { Look } from "./blocks.js";
import { keyId, type InputEvent } from "./keys.js";
import { fuzzy, ListState, renderList, type ListRow } from "./list.js";
import { spread } from "./layout.js";
import { hints } from "./status.js";
import { stringWidth, truncate } from "./width.js";

export interface PickerItem<T> {
  value: T;
  label: string;
  description?: string;
  /** Columns after the description that are never cut (see `ListRow.aside`). */
  aside?: string;
  current?: boolean;
  /** Drawn muted (deprecated, unavailable). */
  dim?: boolean;
  /** Heading the item sits under; items of a group must be next to each other. */
  group?: string;
  /** What the filter matches; default label and description. */
  search?: string;
}

export interface PickerOptions<T> {
  title: string;
  /** Muted text at the right of the title row, e.g. where the list came from. */
  note?: string;
  items: PickerItem<T>[];
  /** Visible rows. */
  rows?: number;
  /** Type-to-filter; without it, digits 1–9 pick a row. Default true. */
  filter?: boolean;
  /** An extra row for text that matches nothing exactly, e.g. `Use "my-model" as model id`. */
  freeText?: (query: string) => PickerItem<T> | null;
  /** Hint pairs before `esc cancel`; default `↑↓ select · enter choose`. */
  keys?: [string, string][];
  /** What Esc does, in the hint row. Default `cancel`. */
  esc?: string;
  empty?: string;
}

export type PickerResult<T> = { kind: "select"; value: T } | { kind: "cancel" } | { kind: "handled" } | null;

export class Picker<T> {
  query = "";
  readonly list: ListState;
  private shown: PickerItem<T>[] = [];
  private height = 0;

  constructor(
    private readonly look: Look,
    readonly opts: PickerOptions<T>,
  ) {
    this.list = new ListState(Math.max(1, opts.rows ?? 8));
    this.refilter();
  }

  /** The highlighted item, if any. */
  get selected(): PickerItem<T> | undefined {
    return this.shown[this.list.selected];
  }

  handle(e: InputEvent): PickerResult<T> {
    const filter = this.opts.filter !== false;
    if (e.kind === "paste") return filter ? this.type(this.query + e.text.replace(/\s+/g, " ")) : null;
    if (e.kind !== "key") return null;
    const id = keyId(e);
    if (id === "escape") return { kind: "cancel" };
    if (id === "enter") return this.selected ? { kind: "select", value: this.selected.value } : { kind: "handled" };
    if (this.list.key(id)) return { kind: "handled" };
    if (!filter && /^[1-9]$/.test(e.text ?? "") && +e.text! <= this.shown.length) return { kind: "select", value: this.shown[+e.text! - 1].value };
    if (!filter) return null;
    if (id === "backspace") return this.type(Array.from(this.query).slice(0, -1).join(""));
    if (id === "ctrl+u") return this.type("");
    if (e.text !== undefined) return this.type(this.query + e.text);
    return null;
  }

  /**
   * The picker as screen lines `width` cells wide, and where the cursor goes (the end of the filter
   * field). The list keeps the tallest height it has had for the current filter, so moving through
   * group headings does not make the dock jump.
   */
  render(width: number): { lines: string[]; cursor?: { row: number; col: number } } {
    const { theme: t } = this.look;
    const title = spread("  " + t.bold(this.opts.title), this.opts.note ? t.fg("muted", this.opts.note) : "", width);
    const lines = [title];
    let cursor: { row: number; col: number } | undefined;
    if (this.opts.filter !== false) {
      const label = "  " + t.fg("muted", "Filter: ");
      const q = truncate(this.query, Math.max(1, width - 10), "");
      lines.push(label + (q || t.fg("muted", "type to narrow the list")));
      cursor = { row: 1, col: stringWidth("  Filter: ") + stringWidth(q) };
    }
    const body = this.body(width);
    this.height = Math.max(this.height, body.length);
    while (body.length < this.height) body.push("");
    lines.push(...body);
    lines.push(
      "  " +
        hints(
          [
            ...(this.opts.keys ?? [
              ["↑↓", "select"],
              ["enter", "choose"],
            ]),
            ["esc", this.opts.esc ?? "cancel"],
          ],
          this.look,
        ),
    );
    return { lines, cursor };
  }

  /** The list rows with a muted heading before each group's first visible row. */
  private body(width: number): string[] {
    const rows: ListRow[] = this.shown.map((i) => ({
      label: i.label,
      description: i.description,
      aside: i.aside,
      tag: i.current ? "(current)" : undefined,
      dim: i.dim,
    }));
    const list = renderList(rows, this.list, width, this.look, { numbered: true, empty: this.opts.empty ?? "nothing matches" });
    if (!this.shown.some((i) => i.group)) return list;
    const over = rows.length > this.list.rows ? 1 : 0;
    const out: string[] = over ? [list[0]] : [];
    let last: string | undefined;
    for (let i = this.list.top, k = over; k < list.length - over; i++, k++) {
      const g = this.shown[i]?.group;
      if (g && g !== last) out.push("  " + this.look.theme.fg("muted", truncate(g, width - 2)));
      last = g;
      out.push(list[k]);
    }
    if (over) out.push(list.at(-1)!);
    return out;
  }

  private type(query: string): PickerResult<T> {
    this.query = query;
    this.refilter();
    return { kind: "handled" };
  }

  /** Keep the items the query matches: in score order, or in their own order when grouped. */
  private refilter(): void {
    const items = this.opts.items;
    const q = this.query.trim();
    let shown = items;
    if (q) {
      // Matches scattered over a long text (`deep` in "claude-opus Claude Opus") are dropped: each
      // character must earn about a run or word-start bonus, or the query must occur as typed.
      const hits = items
        .map((item, i) => {
          const text = item.search ?? `${item.label} ${item.description ?? ""}`;
          const m = fuzzy(q, text);
          return { item, i, m: m && m.score + text.length * 0.1 >= q.length * 4 ? m : null };
        })
        .filter((h) => h.m);
      if (!items.some((i) => i.group)) hits.sort((a, b) => b.m!.score - a.m!.score || a.i - b.i);
      shown = hits.map((h) => h.item);
      const extra = this.opts.freeText?.(q);
      if (extra && !items.some((i) => i.label === q)) shown = [...shown, extra];
    }
    this.shown = shown;
    this.height = 0;
    const current = q
      ? 0
      : Math.max(
          0,
          shown.findIndex((i) => i.current),
        );
    this.list.reset(shown.length, current);
  }
}
