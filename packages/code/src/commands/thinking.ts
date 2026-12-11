import { c } from "../modes/render.js";
import type { SlashCommand } from "./types.js";

export const thinking: SlashCommand = {
  name: "thinking",
  args: "[show|hide]",
  summary: "show the model's thinking while it happens, or hide it",
  whileBusy: true,
  open: (ui, arg) => !!ui.thinking && (ui.thinking(arg), true),
  run: ({ opt, out }) => out.print(c.gray(opt["no-thinking"] ? "thinking is off (--no-thinking)" : "thinking streams here as it happens; --no-thinking turns it off")),
};
