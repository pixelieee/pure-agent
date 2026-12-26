import { c } from "../common/terminal-text.js";
import { row } from "./shared.js";
import type { SlashCommand } from "./types.js";

export const tools: SlashCommand = {
  name: "tools",
  summary: "list the tools the agent can use",
  whileBusy: true,
  run({ session, out }) {
    if (!session.agent.tools.length) out.print(c.gray("no tools"));
    for (const t of session.agent.tools) row(out, t.name, `${c.gray(t.permission.padEnd(6))} ${t.description.split("\n")[0].slice(0, 80)}`);
  },
};
