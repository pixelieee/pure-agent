// The TUI keymap: one key per intent, one intent per key, and the hints read from the same table.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { busyKeys, intentOf, KEYMAP, shortcuts } from "../dist/modes/interactive/keymap.js";

const key = (name, mods = {}) => ({ kind: "key", name, ctrl: false, alt: false, shift: false, ...mods });

describe("keymap", () => {
  test("no two intents share a key", () => {
    const seen = new Map();
    for (const b of KEYMAP) {
      assert.ok(!seen.has(b.key) || seen.get(b.key) === b.intent, `${b.key} is bound to ${seen.get(b.key)} and ${b.intent}`);
      seen.set(b.key, b.intent);
    }
  });

  test("an intent has one key, plus at most one legacy-terminal fallback", () => {
    for (const intent of new Set(KEYMAP.map((b) => b.intent))) {
      const bindings = KEYMAP.filter((b) => b.intent === intent);
      assert.equal(bindings.filter((b) => !b.fallback).length, 1, `${intent}: one main key`);
      assert.ok(bindings.filter((b) => b.fallback).length <= 1, `${intent}: at most one fallback`);
    }
    assert.deepEqual(
      KEYMAP.filter((b) => b.fallback).map((b) => `${b.intent} ${b.key}`),
      ["newline \\ enter", "cycle-mode alt+m"],
    );
    assert.equal(
      KEYMAP.find((b) => b.key === "ctrl+j"),
      undefined,
      "Ctrl+J is not a newline key",
    );
  });

  test("keys map to intents", () => {
    assert.equal(intentOf(key("tab", { shift: true })), "cycle-mode");
    assert.equal(intentOf(key("m", { alt: true })), "cycle-mode");
    assert.equal(intentOf(key("tab")), undefined);
    assert.equal(intentOf(key("enter", { ctrl: true })), "send-other");
    assert.equal(intentOf(key("enter", { alt: true })), undefined, "Alt+Enter is Windows Terminal's full screen");
    assert.equal(intentOf(key("enter")), undefined, "the editor's");
    assert.equal(intentOf(key("e", { alt: true })), "effort");
    assert.equal(intentOf(key("escape")), "stop");
    assert.equal(intentOf(key("up")), "history");
    assert.equal(intentOf(key("up", { ctrl: true })), undefined);
    assert.equal(intentOf(key("o", { ctrl: true })), "expand");
    assert.equal(intentOf(key("d", { ctrl: true })), "exit");
    assert.equal(intentOf({ ...key("?"), text: "?", shift: true }), "shortcuts");
  });

  test("the ? sheet and the busy hints follow the terminal", () => {
    assert.deepEqual(
      shortcuts().map(([k]) => k),
      [
        "enter",
        "ctrl+enter",
        "enter enter",
        "shift+enter",
        "esc",
        "↑",
        "/",
        "shift+tab",
        "alt+m",
        "alt+e",
        "ctrl+b",
        "ctrl+o",
        "ctrl+c",
        "ctrl+l",
        "ctrl+d",
      ],
    );
    const legacy = shortcuts(true);
    assert.deepEqual(
      legacy.find(([, v]) => v === "newline"),
      ["\\ enter", "newline"],
    );
    assert.ok(!legacy.some(([k]) => k === "ctrl+enter" || k === "shift+enter"));
    assert.deepEqual(busyKeys(), [
      [
        ["enter", "send to the task"],
        ["enter enter", "stop & send"],
        ["ctrl+enter", "queue"],
        ["esc", "stop"],
      ],
      [
        ["enter", "send to the task"],
        ["enter enter", "stop & send"],
        ["ctrl+enter", "queue"],
        ["esc", "stop"],
      ],
      [
        ["enter", "send to the task"],
        ["ctrl+enter", "queue"],
        ["esc", "stop"],
      ],
      [
        ["enter", "send to the task"],
        ["esc", "stop"],
      ],
    ]);
    assert.deepEqual(busyKeys(true, false, "steer", true)[0], [
      ["enter", "send to the task"],
      ["enter enter", "stop & send"],
      ["esc", "stop"],
      ["↑", "edit queued"],
    ]);
  });

  test("the key that moves a command to the background is named while the task waits for one, also where there is little room", () => {
    const hints = busyKeys(false, false, "steer", false, true);
    const named = hints.map((keys) => keys.some(([k, does]) => k === "ctrl+b" && does === "to the background"));
    assert.deepEqual(named, [true, true, true, true, false]);
    assert.ok(busyKeys().every((keys) => keys.every(([k]) => k !== "ctrl+b")));
  });

  test("the hints say what Enter does by the setting", () => {
    assert.deepEqual(busyKeys(false, false, "queue")[0], [
      ["enter", "queue for after"],
      ["enter enter", "stop & send"],
      ["ctrl+enter", "send to the task"],
      ["esc", "stop"],
    ]);
    const does = (enter) =>
      shortcuts(false, enter)
        .slice(0, 2)
        .map(([, v]) => v);
    assert.deepEqual(does("steer"), ["send · into the task if busy", "queue if busy"]);
    assert.deepEqual(does("queue"), ["send · queue if busy", "into the task if busy"]);
  });
});
