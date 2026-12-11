import { c } from "../modes/render.js";
import type { SlashCommand } from "./types.js";

export const thinking: SlashCommand = {
  name: "thinking",
  args: "[full|brief|hide]",
  summary: "how thinking shows: in full, its latest lines, or hidden (saved)",
  whileBusy: true,
  open: (ui, arg) => !!ui.thinking && (ui.thinking(arg), true),
  run: ({ opt, out }) =>
    out.print(c.gray(opt["no-thinking"] ? "thinking is off (--no-thinking)" : "thinking streams here as it happens; --no-thinking turns it off")),
};
