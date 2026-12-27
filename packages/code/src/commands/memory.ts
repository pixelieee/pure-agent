import { c, safe } from "../common/terminal-text.js";
import { tilde } from "../config/paths.js";
import type { SlashCommand } from "./types.js";

export const memory: SlashCommand = {
  name: "memory",
  summary: "what later conversations are told: the files, and how to edit them",
  whileBusy: true,
  run({ out, memory }) {
    if (memory.off) out.print(c.yellow(`memory is off: ${memory.off}`));
    for (const f of memory.read()) {
      const size = f.bytes ? `${f.bytes.toLocaleString("en-US")} bytes` : "empty";
      out.print(`  ${c.bold(f.level === "global" ? "all projects" : "this project")} ${c.gray(`${size} ·`)} ${safe(tilde(f.path))}`);
      if (f.problem) out.print(c.yellow(`    it ${safe(f.problem)}`));
    }
    out.print(c.gray("one fact or preference per line · edit the files in any editor, or make them; your next message goes by them"));
  },
};
