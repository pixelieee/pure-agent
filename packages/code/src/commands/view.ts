import { c } from "../common/terminal-text.js";
import type { SlashCommand } from "./types.js";

/** How things show in the TUI: thinking, tool output, theme. The TUI opens a picker; with an argument it sets one. */
export const view: SlashCommand = {
  name: "view",
  args: "[thinking|tools|theme value]",
  summary: "how thinking, tool output and colours show (saved)",
  whileBusy: true,
  open: (ui, arg) => !!ui.view && (ui.view(arg), true),
  run: ({ opt, out }) =>
    out.print(
      c.gray(
        opt["no-thinking"]
          ? "thinking is off (--no-thinking)"
          : "/view is for the full-screen interface; set thinking, toolOutput and theme in ~/.pure/config.json",
      ),
    ),
};
