// The live slash-command menu: while the input line is "/" plus a command name, the matching commands
// are listed under the prompt and narrowed as you type. It only reacts to readline's keypress events
// and draws with relative cursor moves (CSI A/B/C, CSI J), which Windows Terminal, conhost (through
// libuv) and POSIX terminals all support; it never moves readline's cursor or edits its line.
import type { Interface } from "node:readline";
import { matchCommands, typedName } from "../../commands/parse.js";

export interface MenuStreams {
  input: NodeJS.EventEmitter;
  output: NodeJS.WritableStream & { columns?: number };
}

export interface Menu {
  /** Show the menu only while the main prompt is waiting (not during a task or an approval prompt). */
  enabled: boolean;
  /** Lines the menu currently takes on screen (0 = hidden). */
  readonly shown: number;
  /** Erase the menu, e.g. before the prompt is abandoned. */
  hide(): void;
}

/** Rows of commands shown; more are counted on one extra row. Every command fits today, and so do they in a
 *  window of 24 rows, below the line that is typed. */
const MAX = 22;

/** Colors for a command and its description; identity functions draw it plain. */
export interface MenuStyle {
  name(s: string): string;
  desc(s: string): string;
}

export function attachMenu(rl: Interface, { input, output }: MenuStreams, style: MenuStyle): Menu {
  let shown = 0;
  let dismissed: string | null = null; // the line Esc was pressed on; the menu stays away until it changes
  let pending = false;

  // Draw `lines` (or erase with []) below the input line and put the cursor back where it was.
  const draw = (lines: string[]) => {
    if (!shown && !lines.length) return;
    const cols = output.columns || 80;
    const cur = rl.getCursorPos();
    // The row the line ends on. With the cursor elsewhere, count characters: the menu only shows for
    // short ASCII lines, and a line too long for this is one readline redraws (erasing the menu) anyway.
    const end = rl.cursor === rl.line.length ? cur.rows : Math.floor((plainWidth(rl.getPrompt()) + rl.line.length) / cols);
    let s = end > cur.rows ? `\x1b[${end - cur.rows}B` : "";
    s += "\r\n\x1b[J" + lines.join("\r\n");
    const up = Math.max(lines.length, 1) + end - cur.rows;
    s += `\x1b[${up}A\r` + (cur.cols ? `\x1b[${cur.cols}C` : "");
    output.write(s);
    shown = lines.length;
  };

  const render = () => {
    pending = false;
    const name = menu.enabled && rl.line !== dismissed ? typedName(rl.line) : null;
    if (rl.line !== dismissed) dismissed = null;
    const hits = name === null ? [] : matchCommands(name);
    const cols = (output.columns || 80) - 1;
    const width = Math.max(0, ...hits.map((c) => c.name.length + (c.args ? c.args.length + 1 : 0))) + 3;
    // Every row is clipped to the window width minus one, so no row wraps and the cursor maths holds.
    const lines = hits.slice(0, MAX).map((c) => {
      const left = `/${c.name}${c.args ? " " + c.args : ""}`;
      const row = ("  " + left.padEnd(width) + c.summary).slice(0, cols);
      const nameEnd = 2 + left.length;
      return (
        row.slice(0, 2) +
        style.name(row.slice(2, nameEnd)) +
        row.slice(nameEnd, 2 + width) +
        (row.length > 2 + width ? style.desc(row.slice(2 + width)) : "")
      );
    });
    if (hits.length > MAX) lines.push(`  … ${hits.length - MAX} more`.slice(0, cols));
    draw(lines);
  };

  // Before readline sees the key: Enter and Esc erase the menu while the cursor is still on the line.
  input.prependListener("keypress", (_s: string, key?: { name?: string }) => {
    if (key?.name === "return" || key?.name === "enter") draw([]);
    else if (key?.name === "escape") {
      dismissed = rl.line;
      draw([]);
    }
  });
  // After readline has updated the line (Tab completion lands a tick later, so wait for it).
  input.on("keypress", () => {
    if (!pending) {
      pending = true;
      setImmediate(render);
    }
  });

  const menu: Menu = {
    enabled: false,
    get shown() {
      return shown;
    },
    hide: () => draw([]),
  };
  return menu;
}

/** Width of a prompt: its text without ANSI codes (prompts are ASCII plus "›"). */
const plainWidth = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").length;
