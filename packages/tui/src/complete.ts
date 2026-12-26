// Menus that open under the input box while typing: the slash-command menu for a line that is `/`
// plus a name (`/model`, `/skill:deploy`), and the file list for an `@` word at the cursor. The completer sits in front of the
// editor: while a menu is open it takes the list keys (↑↓, Ctrl+P/N, PgUp/PgDn), Tab, Enter and
// Esc; every other key goes to the editor, and the menu follows the text.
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
  /** Paths for `@` mentions (e.g. `() => repoFiles(cwd)`), read once, when the first `@` is typed. */
  files?: () => Promise<string[]>;
  /** Called when the menu changed on its own (the file list arrived), so the caller redraws. */
  onUpdate?: () => void;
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
/** Most file rows a filter keeps. */
const FILE_HITS = 50;

export class Completer {
  private items: Item[] | null = null;
  private kind: "slash" | "file" = "slash";
  private readonly list: ListState;
  /** The text Esc closed the menu on; it stays closed until the text changes. */
  private dismissed: string | null = null;
  private query: string | null = null;
  /** Where the `@` word starts. */
  private start = 0;
  private files: string[] | null = null;
  private loading: Promise<void> | null = null;

  constructor(
    readonly editor: Editor,
    private readonly opts: CompleterOptions,
  ) {
    this.list = new ListState(opts.rows ?? 6);
  }

  get open(): boolean {
    return this.items !== null;
  }

  /** Route one input event to the open menu or to the editor. */
  handle(e: InputEvent): EditorResult {
    if (this.items && e.kind === "key") {
      const id = keyId(e);
      if (LIST_KEYS.has(id)) return (this.list.key(id), HANDLED);
      const item = this.items[this.list.selected];
      if (id === "escape") return ((this.dismissed = this.editor.text), this.close(), HANDLED);
      if ((id === "tab" || id === "enter") && item && this.kind === "file") {
        // A directory keeps the list open on its contents; a file ends the word.
        this.editor.replace(this.start, this.editor.cursor, item.insert + (item.insert.endsWith("/") ? "" : " "));
        return (this.update(), HANDLED);
      }
      if (id === "tab" && item) return (this.accept(item.insert + " "), HANDLED);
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
    if (ed.mode !== "prompt" || this.dismissed !== null) return this.close();
    const slash = ed.cursor === ed.text.length ? /^\/([\w-]*(?::[^\s/]*)?)$/.exec(ed.text) : null;
    const at = slash || !this.opts.files ? null : /(?:^|\s)@([^\s@"]*)$/.exec(ed.text.slice(0, ed.cursor));
    if (at && /\S/.test(ed.text[ed.cursor] ?? " ")) return this.close();
    const m = slash ?? at;
    if (!m) return this.close();
    const kind = slash ? "slash" : "file";
    if (this.items && kind === this.kind && m[1] === this.query) return;
    [this.kind, this.query, this.start] = [kind, m[1], ed.cursor - m[1].length - 1];
    this.items = slash ? this.slash(m[1]) : this.file(m[1]);
    this.list.reset(this.items.length);
  }

  /** The menu's rows and hint row, for under the input box; nothing when closed. */
  render(width: number): string[] {
    if (!this.items) return [];
    const look = this.opts.look;
    const rows = this.items.map((i) => i.row);
    const file = this.kind === "file";
    const keys: [string, string][] = !rows.length
      ? []
      : file
        ? [
            ["↑↓", "select"],
            ["tab", "insert"],
          ]
        : [
            ["↑↓", "select"],
            ["tab", "complete"],
            ["enter", "run"],
          ];
    const empty = !file ? "no matching command" : this.files ? "no matching file" : "listing files…";
    const list = renderList(rows, this.list, width, look, { empty, maxLabel: file ? width : undefined });
    return [...list, "  " + hints([...keys, ["esc", "close"]], look)];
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
    // A name that is typed in full comes first, also before one that differs in capitals only.
    const typed = (s: { item: Item }) => Number(s.item.insert === `/${query}`);
    if (query) scored.sort((a, b) => typed(b) - typed(a) || b.score - a.score || a.i - b.i);
    return scored.map((s) => s.item);
  }

  /**
   * Paths matching `query`, a match in the file name counting more. With no query, or one naming a
   * directory (`src/`), what that directory holds, directories first.
   */
  private file(query: string): Item[] {
    if (!this.files) {
      this.loading ??= this.opts.files!()
        .then(withDirs, () => [])
        .then((f) => {
          this.files = f;
          this.query = null;
          this.update();
          this.opts.onUpdate?.();
        });
      return [];
    }
    const item = (path: string, highlight: number[] = []): Item => ({
      row: { label: path, highlight },
      insert: "@" + (/\s/.test(path) ? `"${path}"` : path),
    });
    if (!query || query.endsWith("/")) {
      const inside = this.files.filter((p) => p.startsWith(query) && p !== query && !p.slice(query.length, -1).includes("/"));
      if (inside.length || !query) return inside.map((p) => item(p));
    }
    const hits: { path: string; score: number; positions: number[] }[] = [];
    for (const path of this.files) {
      const base = path.lastIndexOf("/", path.length - 2) + 1;
      const whole = fuzzy(query, path);
      const name = base ? fuzzy(query, path.slice(base)) : null;
      if (name && (!whole || name.score + 15 > whole.score))
        hits.push({ path, score: name.score + 15, positions: name.positions.map((p) => p + base) });
      else if (whole) hits.push({ path, ...whole });
    }
    hits.sort((a, b) => b.score - a.score || a.path.length - b.path.length);
    return hits.slice(0, FILE_HITS).map((h) => item(h.path, h.positions));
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

/** Directories (`src/`) first, then the files, each sorted. */
function withDirs(files: string[]): string[] {
  const dirs = new Set<string>();
  for (const f of files) for (let i = f.indexOf("/"); i > 0; i = f.indexOf("/", i + 1)) dirs.add(f.slice(0, i + 1));
  return [...[...dirs].sort(), ...[...files].sort()];
}
