import { c } from "../common/terminal-text.js";
import { formatHelp } from "./format.js";
import type { SlashCommand } from "./types.js";

export const help: SlashCommand = {
  name: "help",
  summary: "list commands and how to send text that starts with /",
  whileBusy: true,
  open: (ui) => !!ui.help && (ui.help(), true),
  run: (ctx) =>
    ctx.out.print(
      `${formatHelp(ctx.commands)}\n\n${c.gray("//text sends /text to the model; paths like /src/app.ts go as typed. pure --help lists the options.")}`,
    ),
};
