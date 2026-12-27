import { c, safe } from "../common/terminal-text.js";
import { tilde } from "../config/paths.js";
import type { SlashCommand } from "./types.js";

export const memory: SlashCommand = {
  name: "memory",
  args: "[undo]",
  summary: "what later conversations are told: the files, and how to edit them; undo takes the last /remember back",
  whileBusy: true,
  run({ out, memory }, arg) {
    if (arg === "undo") {
      try {
        out.print(`taken out again: ${safe(memory.undo().line)}`);
      } catch (err) {
        out.print(c.red(safe((err as Error).message)));
      }
      return;
    }
    if (arg) return out.print(c.gray("/memory shows the files · /memory undo takes the last /remember back"));
    if (memory.off) out.print(c.yellow(`memory is off: ${memory.off}`));
    for (const f of memory.read()) {
      const size = f.bytes ? `${f.bytes.toLocaleString("en-US")} bytes` : "empty";
      out.print(`  ${c.bold(f.level === "global" ? "all projects" : "this project")} ${c.gray(`${size} ·`)} ${safe(tilde(f.path))}`);
      if (f.problem) out.print(c.yellow(`    it ${safe(f.problem)}`));
    }
    out.print(c.gray("/remember <text> adds a line · edit the files in any editor, or make them; your next message goes by them"));
  },
};
