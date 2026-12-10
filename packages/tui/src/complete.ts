// Menus that open under the input box while typing: the slash-command menu for a line that is `/`
// plus a name. The completer sits in front of the editor: while a menu is open it takes the list
// keys (↑↓, Ctrl+P/N, PgUp/PgDn), Tab, Enter and Esc; every other key goes to the editor, and the
// menu follows the text.
import type { Look } from "./blocks.js";
import type { Editor, EditorResult } from "./editor.js";
import { keyId, type InputEvent } from "./keys.js";
import { fuzzy, ListState, renderList, type ListRow } from "./list.js";
import { hints } from "./status.js";

/** A slash command as the menu shows it; the cli's command registry has this shape. */
export interface SlashCommand {
  name: string;
  /** Argument synopsis, e.g. `[id]`. */
  args?: string;
  description: string;
  aliases?: string[];
}

export interface CompleterOptions {
  look: Look;
  /** The commands to offer, read each time the menu opens. */
  commands: () => readonly SlashCommand[];
  /** Visible rows of a menu. */
  rows?: number;
}

interface Item {
  row: ListRow;
  /** Text the selected item puts in the box. */
  insert: string;
}

const LIST_KEYS = new Set(["up", "down", "ctrl+p", "ctrl+n", "pageup", "pagedown"]);
const HANDLED: EditorResult = { kind: "handled" };

export class Completer {
  private items: Item[] | null = null;
  private readonly list: ListState;
  /** The text Esc closed the menu on; it stays closed until the text changes. */
  private dismissed: string | null = null;
  private query: string | null = null;

  constructor(readonly editor: Editor, private readonly opts: CompleterOptions) {
    this.list = new ListState(opts.rows ?? 6);
  }

  get open(): boolean {
    return this.items !== null;
  }

  /** Route one input event to the open menu or to the editor. */
  handle(e: InputEvent): EditorResult {
    if (this.items && e.kind === "key") {
      const id = keyId(e);
      if (LIST_KEYS.has(id)) return this.list.key(id), HANDLED;
      const item = this.items[this.list.selected];
      if (id === "escape") return (this.dismissed = this.editor.text), this.close(), HANDLED;
      if (id === "tab" && item) return this.accept(item.insert + " "), HANDLED;
      if (id === "enter" && item) {
        this.accept(item.insert);
        return this.editor.handle(e);
      }
    }
    const r = this.editor.handle(e);
    this.update();
    return r;
  }

  /** Open, narrow or close the menu for the editor's current text. */
  update(): void {
    const ed = this.editor;
    if (ed.text !== this.dismissed) this.dismissed = null;
    const m = ed.mode === "prompt" && this.dismissed === null && ed.cursor === ed.text.length ? /^\/([\w-]*)$/.exec(ed.text) : null;
    if (!m) return this.close();
    if (m[1] === this.query && this.items) return;
    this.query = m[1];
    this.items = this.slash(m[1]);
    this.list.reset(this.items.length);
  }

  /** The menu's rows and hint row, for under the input box; nothing when closed. */
  render(width: number): string[] {
    if (!this.items) return [];
    const look = this.opts.look;
    const rows = this.items.map((i) => i.row);
    const keys: [string, string][] = rows.length ? [["↑↓", "select"], ["tab", "complete"], ["enter", "run"], ["esc", "close"]] : [["esc", "close"]];
    return [...renderList(rows, this.list, width, look, { empty: "no matching command" }), "  " + hints(keys, look)];
  }

  private slash(query: string): Item[] {
    const scored: { item: Item; score: number; i: number }[] = [];
    this.opts.commands().forEach((c, i) => {
      // An alias match counts a little less than the same match on the name.
      let best: { score: number; positions: number[]; alias?: string } | null = null;
      for (const n of [c.name, ...(c.aliases ?? [])]) {
        const f = fuzzy(query, n);
        const score = f && f.score - (n === c.name ? 0 : 1);
        if (f && score !== null && (!best || score > best.score)) best = { score, positions: f.positions, alias: n === c.name ? undefined : n };
      }
      if (!best) return;
      const label = `/${c.name}${c.args ? " " + c.args : ""}`;
      const description = best.alias ? `${c.description} (/${best.alias})` : c.description;
      const highlight = best.alias ? [] : best.positions.map((p) => p + 1);
      scored.push({ item: { row: { label, description, highlight }, insert: `/${c.name}` }, score: best.score, i });
    });
    if (query) scored.sort((a, b) => b.score - a.score || a.i - b.i);
    return scored.map((s) => s.item);
  }

  private accept(text: string): void {
    this.editor.setText(text);
    this.close();
  }

  private close(): void {
    this.items = null;
    this.query = null;
  }
}
