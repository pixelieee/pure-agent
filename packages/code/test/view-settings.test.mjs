// /view settings: scheme selection, argument parsing, live picker preview/revert and diffed persistence.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEFAULT_SCHEME, findScheme } from "@pure-agent/tui";
import { parseViewArg, startScheme, VIEW_USAGE, ViewState } from "../dist/modes/interactive/view-settings.js";

const key = (name) => ({ kind: "key", name, ctrl: false, alt: false, shift: false, text: "" });

describe("startScheme", () => {
  test("prefers valid env scheme over saved scheme, falling back to saved then default", () => {
    assert.equal(startScheme("dracula", "classic"), "dracula");
    assert.equal(startScheme("not-a-scheme", "classic"), "classic");
    assert.equal(startScheme(undefined, "not-a-scheme"), DEFAULT_SCHEME);
    assert.equal(startScheme(), DEFAULT_SCHEME);
  });
});

describe("parseViewArg", () => {
  test("resolves aliases case-insensitively and normalizes thinking values", () => {
    assert.deepEqual(parseViewArg("COLOURS Dracula"), { key: "scheme", value: "dracula" });
    assert.deepEqual(parseViewArg("colors classic"), { key: "scheme", value: "classic" });
    assert.deepEqual(parseViewArg("scheme pure"), { key: "scheme", value: "pure" });
    assert.deepEqual(parseViewArg("background LIGHT"), { key: "theme", value: "light" });
    assert.deepEqual(parseViewArg("theme dark"), { key: "theme", value: "dark" });
    assert.deepEqual(parseViewArg("thinking hide"), { key: "thinking", value: "hide" });
    assert.deepEqual(parseViewArg("thinking show"), { key: "thinking", value: "full" });
    assert.deepEqual(parseViewArg("tools full"), { key: "toolOutput", value: "full" });
    assert.deepEqual(parseViewArg("tool brief"), { key: "toolOutput", value: "brief" });
    assert.deepEqual(parseViewArg("output full"), { key: "toolOutput", value: "full" });
  });

  test("rejects unknown settings and invalid values", () => {
    assert.equal(parseViewArg(""), undefined);
    assert.equal(parseViewArg("unknown full"), undefined);
    assert.equal(parseViewArg("constructor full"), undefined);
    assert.equal(parseViewArg("__proto__ full"), undefined);
    assert.equal(parseViewArg("thinking loud"), undefined);
    assert.equal(parseViewArg("background sepia"), undefined);
    assert.equal(parseViewArg("tools verbose"), undefined);
    assert.equal(parseViewArg("colours no-such-scheme"), undefined);
    assert.match(VIEW_USAGE, /\/view takes colours <name>/);
  });
});

describe("ViewState", () => {
  test("initializes from env overrides over saved options and updates look in place", () => {
    const state = new ViewState({ PURE_SCHEME: "dracula", PURE_THEME: "light", PURE_THINKING: "brief" }, "linux", {
      scheme: "classic",
      theme: "dark",
      thinking: "full",
      toolOutput: "full",
    });
    const transcript = { thinkingView: state.initialThinking, toolView: state.initialToolOutput };
    assert.deepEqual(state.current(transcript), {
      scheme: "dracula",
      theme: "light",
      thinking: "brief",
      toolOutput: "full",
    });

    const sharedLook = state.look;
    const beforeTheme = sharedLook.theme;
    const res = state.apply({ scheme: "pure", theme: "dark", thinking: "brief", toolOutput: "full" }, transcript);
    assert.equal(state.look, sharedLook, "shared Look object identity stays intact");
    assert.notEqual(state.look.theme, beforeTheme, "theme object is replaced in place");
    assert.deepEqual(res, {
      changed: { scheme: "pure", theme: "dark" },
      note: `colours: ${findScheme("pure").label} · background: dark`,
    });
    assert.equal(state.apply(state.current(transcript), transcript), undefined, "unchanged settings return undefined");
  });

  test("picker previews background live, reverts on cancel, and diffs against saved state after preview", () => {
    const state = new ViewState({ PURE_THEME: "dark" }, "linux", { scheme: "pure", theme: "dark" });
    const transcript = { thinkingView: state.initialThinking, toolView: state.initialToolOutput };
    const initialTheme = state.look.theme;

    let redraws = 0;
    const first = state.picker(state.current(transcript), () => redraws++);
    // Move to Background row (row 1) and toggle dark -> light.
    first.picker.handle(key("down"));
    first.picker.handle(key("right"));
    assert.equal(redraws, 1);
    assert.equal(state.current(transcript).theme, "light", "preview updates active theme immediately");
    assert.notEqual(state.look.theme, initialTheme);

    // Esc calls revert, restoring dark theme and requesting a redraw.
    first.revert();
    assert.equal(redraws, 2);
    assert.equal(state.current(transcript).theme, "dark");

    // Reopen, toggle dark -> light, confirm with Enter: apply must still report theme as changed despite live preview.
    const second = state.picker(state.current(transcript), () => redraws++);
    second.picker.handle(key("down"));
    second.picker.handle(key("right"));
    const picked = second.picker.handle(key("enter"));
    assert.equal(picked?.kind, "select");
    const applied = state.apply(second.apply(picked.value), transcript);
    assert.deepEqual(applied, { changed: { theme: "light" }, note: "background: light" });
    assert.equal(state.current(transcript).theme, "light");
  });
});
