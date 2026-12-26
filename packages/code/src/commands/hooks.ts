import type { HookDef, HookStatus } from "../config/hooks.js";
import { c, safe } from "../common/terminal-text.js";
import { tilde } from "../config/paths.js";
import type { SlashCommand } from "./types.js";

const STATUS: Record<HookStatus, (s: string) => string> = { runs: c.green, pending: c.yellow, listed: c.gray };
const LABEL: Record<HookStatus, string> = { runs: "runs", pending: "not approved", listed: "not run" };
const commandText = (d: HookDef) => (Array.isArray(d.command) ? d.command.join(" ") : d.command);

export const hooks: SlashCommand = {
  name: "hooks",
  args: "[approve]",
  summary: "list the hooks, or approve this project's",
  whileBusy: true,
  run({ hooks: set, out }, arg) {
    if (arg && arg !== "approve")
      return out.print(c.red(`unknown argument "${safe(arg)}" · /hooks lists them, /hooks approve approves the project's`));
    if (arg === "approve") {
      const n = set.approvePending();
      return out.note(n ? `approved ${n} project hook${n === 1 ? "" : "s"}; they run from now on` : "no project hooks wait for approval");
    }
    if (!set.defs.length) return out.print(c.gray("no hooks · add them to ~/.pure/config.json or .pure/config.json (Claude Code's format)"));
    let file = "";
    for (const d of set.defs) {
      if (d.file !== file) {
        file = d.file;
        out.print(c.gray(`${tilde(file)}${d.source === "claude" ? " · Claude Code's hooks are listed, never run here" : ""}`));
      }
      const s = set.status(d);
      out.print(`  ${d.event.padEnd(18)} ${safe(d.matcher ?? "*").padEnd(12)} ${safe(commandText(d)).slice(0, 60)}  ${STATUS[s](LABEL[s])}`);
      if (d.source !== "project") continue;
      const files = set.covers(d);
      out.print(
        c.gray(
          files.length
            ? `    approval covers ${files.map((f) => safe(f).replaceAll("\n", "\\n")).join(", ")}`
            : "    names no file of the project: a later change to what it runs is not noticed",
        ),
      );
    }
    if (set.defs.some((d) => set.status(d) === "pending"))
      out.print(c.gray("/hooks approve runs the project's hooks from now on; editing one, or a file its approval covers, needs approving again"));
  },
};
