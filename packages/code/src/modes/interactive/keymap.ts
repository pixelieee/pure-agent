// The TUI's keys: one table from key to intent. The key handler (app.ts), the `?` sheet and the hints
// under the input while a task runs are all read from it, so they cannot drift apart.
//
// One key per intent, and no key for two intents. The exception is a fallback for terminals that cannot
// send the main key (`fallback`): Alt+M for Shift+Tab, which some Windows consoles swallow, and `\` then
// Enter for Shift+Enter, which legacy terminals send as plain Enter.
//
// Enter while a task runs does what the `enterWhileRunning` setting says: put the message into the task, or queue it.
// Ctrl+Enter does the other.
//
// No Alt+Enter: Windows Terminal takes it for full screen. To interrupt and send, press Enter twice: the second one (on
// the now empty input) stops the task and sends at once what still waits.
import type { Key } from "@pure-agent/tui";
import type { EnterWhileRunning } from "../../config/settings.js";

export type Intent =
  | "send"
  | "send-other"
  | "interrupt-send"
  | "newline"
  | "stop"
  | "history"
  | "commands"
  | "cycle-mode"
  | "effort"
  | "background"
  | "expand"
  | "clear"
  | "redraw"
  | "exit"
  | "shortcuts";

export interface Binding {
  intent: Intent;
  /** The key as written in hints: `ctrl+enter`, `↑`, `?`. */
  key: string;
  /** What it does, for the `?` sheet; by the `enterWhileRunning` setting where that changes it. */
  does: string | Record<EnterWhileRunning, string>;
  /** Another key for an intent whose main key some terminals cannot send. */
  fallback?: true;
  /** Shown on terminals that can (`kitty`) or cannot (`legacy`) tell Ctrl+Enter and Shift+Enter from Enter. */
  only?: "kitty" | "legacy";
  /** Handled by the input itself (the editor or the slash menu); the table only names it. */
  editor?: true;
  /** Not listed in the `?` sheet. */
  unlisted?: true;
}

export const KEYMAP: readonly Binding[] = [
  { intent: "send", key: "enter", does: { steer: "send · into the task if busy", queue: "send · queue if busy" }, editor: true },
  { intent: "send-other", key: "ctrl+enter", does: { steer: "queue if busy", queue: "into the task if busy" }, only: "kitty" },
  { intent: "interrupt-send", key: "enter enter", does: "interrupt & send if busy", editor: true },
  { intent: "newline", key: "shift+enter", does: "newline", editor: true, only: "kitty" },
  { intent: "newline", key: "\\ enter", does: "newline", editor: true, fallback: true, only: "legacy" },
  { intent: "stop", key: "esc", does: "interrupt" },
  { intent: "history", key: "↑", does: "history · edit queued" },
  { intent: "commands", key: "/", does: "commands", editor: true },
  { intent: "cycle-mode", key: "shift+tab", does: "cycle mode" },
  { intent: "cycle-mode", key: "alt+m", does: "cycle mode", fallback: true },
  { intent: "effort", key: "alt+e", does: "effort" },
  { intent: "background", key: "ctrl+b", does: "command to the background" },
  { intent: "expand", key: "ctrl+o", does: "expand · collapse output" },
  { intent: "clear", key: "ctrl+c", does: "clear · twice to exit" },
  { intent: "redraw", key: "ctrl+l", does: "redraw" },
  { intent: "exit", key: "ctrl+d", does: "exit" },
  { intent: "shortcuts", key: "?", does: "shortcuts", unlisted: true },
];

const NAMES: Record<string, string> = { esc: "escape", "↑": "up" };

/** Whether `k` is the binding's key. Ctrl and Alt must match exactly; Shift only when the binding names it. */
export function matches(b: Binding, k: Key): boolean {
  const parts = b.key.split("+");
  const name = NAMES[parts.at(-1)!] ?? parts.at(-1)!;
  const mods = new Set(parts.slice(0, -1));
  if (name.length === 1 && !/[a-z]/.test(name)) return k.text === name;
  return k.name === name && k.ctrl === mods.has("ctrl") && k.alt === mods.has("alt") && (!mods.has("shift") || k.shift);
}

/** The intent of a key the app handles (not the editor's), if any. */
export function intentOf(k: Key): Intent | undefined {
  return KEYMAP.find((b) => !b.editor && matches(b, k))?.intent;
}

const shown = (b: Binding, legacy: boolean) => !b.only || b.only === (legacy ? "legacy" : "kitty");
const keyOf = (intent: Intent, legacy: boolean) => KEYMAP.find((b) => b.intent === intent && shown(b, legacy))?.key;

/** The `?` sheet: key and what it does. `legacy`: the terminal cannot tell Ctrl/Shift+Enter from Enter. */
export function shortcuts(legacy = false, enter: EnterWhileRunning = "steer"): [string, string][] {
  return KEYMAP.filter((b) => !b.unlisted && shown(b, legacy)).map((b) => [b.key, typeof b.does === "string" ? b.does : b.does[enter]]);
}

/**
 * Keys while a task runs, longest first; `legacy` as for shortcuts (no Ctrl+Enter there), `enter` the setting.
 * `waiting`: the agent only waits for work beside it, so Enter sends at once. `queued`: a message is in the queue.
 * `command`: the task waits for a shell command, which may go to the background.
 */
export function busyKeys(legacy = false, waiting = false, enter: EnterWhileRunning = "steer", queued = false, command = false): [string, string][][] {
  if (waiting)
    return [
      [
        [keyOf("send", legacy)!, "send now"],
        [keyOf("stop", legacy)!, "stop all"],
      ],
    ];
  const say = (what: EnterWhileRunning, long: boolean) => (what === "steer" ? "send to the task" : long ? "queue for after" : "queue");
  const send = (long: boolean): [string, string] => [keyOf("send", legacy)!, say(enter, long)];
  const otherKey = keyOf("send-other", legacy);
  const other: [string, string][] = otherKey ? [[otherKey, say(enter === "steer" ? "queue" : "steer", false)]] : [];
  const stop: [string, string] = [keyOf("stop", legacy)!, "stop"];
  const now: [string, string] = [keyOf("interrupt-send", legacy)!, "stop & send"];
  const edit: [string, string][] = queued ? [[keyOf("history", legacy)!, "edit queued"]] : [];
  const move: [string, string][] = command ? [[keyOf("background", legacy)!, "to the background"]] : [];
  return [
    [send(true), now, ...other, ...move, stop, ...edit],
    [send(false), now, ...other, ...move, stop],
    [send(false), ...other, ...move, stop],
    [send(false), ...move, stop],
    ...(command ? [[send(false), stop]] : []),
  ];
}
