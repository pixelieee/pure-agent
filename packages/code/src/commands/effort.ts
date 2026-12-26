import { EFFORT_LEVELS, type Effort } from "@pure-agent/ai";
import { c } from "../common/terminal-text.js";
import { remember, row } from "./shared.js";
import type { SlashCommand } from "./types.js";

export const effort: SlashCommand = {
  name: "effort",
  args: "[level]",
  summary: "show the effort, or set it: low, medium, high, xhigh, max",
  open: (ui, arg) => !arg && !!ui.pickEffort && (ui.pickEffort(), true),
  run({ session, out }, arg) {
    if (arg && !EFFORT_LEVELS.includes(arg as Effort)) out.print(c.red(`effort is one of ${EFFORT_LEVELS.join(", ")}`));
    else if (arg) {
      // A level the model doesn't take becomes the nearest one it does (the highest below, else the lowest).
      const levels = session.modelInfo()?.efforts;
      const used = session.setEffort(arg as Effort);
      if (used !== arg) out.print(c.gray(`${session.model} takes ${levels!.join(", ")}: using ${used}`));
      if (!session.hasTemporaryProvider) remember(out, { effort: used });
    }
    row(out, "effort", session.effortUsed + (session.effortOff ? c.gray(" (not sent in compatible mode)") : ""));
  },
};
