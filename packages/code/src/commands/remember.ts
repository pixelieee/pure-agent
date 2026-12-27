import { c, safe } from "../common/terminal-text.js";
import type { SlashCommand } from "./types.js";

export const remember: SlashCommand = {
  name: "remember",
  args: "[--global] <text>",
  summary: "keep a fact or preference for later conversations in this project, or with --global in all",
  whileBusy: true,
  run({ out, memory }, arg) {
    const [, global, text] = /^(--global(?=\s|$))?\s*([\s\S]*)$/.exec(arg)!;
    if (!text) return out.print(c.gray("/remember [--global] <text> keeps a fact or preference for later conversations · /memory shows them"));
    try {
      const { line } = memory.add(global ? "global" : "project", text);
      out.print(`remembered for ${global ? "all projects" : "this project"}: ${safe(line)}`, c.gray("/memory undo takes it out again"));
      if (memory.off) out.print(c.yellow(`memory is off, so the model does not get it: ${memory.off}`));
    } catch (err) {
      out.print(c.red(safe((err as Error).message)));
    }
  },
};
