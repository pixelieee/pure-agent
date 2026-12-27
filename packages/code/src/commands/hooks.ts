import type { HookStatus } from "../config/hooks.js";
import { c, safe } from "../common/terminal-text.js";
import { tilde } from "../config/paths.js";
import { hookRow } from "../modes/extensions.js";
import { approveShown, details } from "./shared.js";
import type { CommandContext, SlashCommand } from "./types.js";

const STATUS: Record<HookStatus, (s: string) => string> = { runs: c.green, pending: c.yellow, listed: c.gray, off: c.gray };
const LABEL: Record<HookStatus, string> = { runs: "runs", pending: "not approved", listed: "not run", off: "off" };

/** Every hook, whole: what is approved is what was shown here. */
function list(ctx: CommandContext): void {
  const { hooks: set, out } = ctx;
  if (!set.defs.length) return out.print(c.gray("no hooks · add them to ~/.pure/config.json or .pure/config.json (Claude Code's format)"));
  let shownFile = "";
  const rows = set.defs.map((d) => hookRow(ctx, d));
  for (const { source, file, event, status, id, ...rest } of rows) {
    if (file !== shownFile) {
      shownFile = file;
      out.print(c.gray(`${tilde(file)}${source === "claude" ? " · Claude Code's hooks are listed, never run here" : ""}`));
    }
    out.print(`  ${event.padEnd(18)} ${STATUS[status](LABEL[status])}`);
    const none = source === "project" && !rest.scripts?.length;
    details(out, none ? { ...rest, scripts: undefined } : rest);
    if (none && id) out.print(c.gray("    names no file of the project: a later change to what it runs is not noticed"));
    if (none && !id) out.print(c.yellow("    names too much to check by now, so it can't be approved"));
  }
  set.shown = rows.flatMap((r) => (r.status === "pending" && r.id) || []);
  if (rows.some((r) => r.status === "pending"))
    out.print(c.gray("/hooks approve runs the project's hooks from now on; editing one, or a file its approval covers, needs approving again"));
}

export const hooks: SlashCommand = {
  name: "hooks",
  args: "[approve]",
  summary: "list the hooks, or approve this project's",
  whileBusy: true,
  run(ctx, arg) {
    const { hooks: set, out } = ctx;
    if (!arg) return list(ctx);
    if (arg !== "approve") return out.print(c.red(`unknown argument "${safe(arg)}" · /hooks lists them, /hooks approve approves the project's`));
    const waiting = set.defs.filter((d) => set.status(d) === "pending");
    const ids = waiting.flatMap((d) => set.id(d) ?? []);
    if (!ids.length)
      return out.note(
        waiting.length ? "nothing to approve: the hooks that wait name too much to check · /hooks lists them" : "no project hooks wait for approval",
      );
    if (approveShown(out, set, ids, "/hooks", () => list(ctx)))
      out.note(`approved ${ids.length} project hook${ids.length === 1 ? "" : "s"}; they run from now on`);
  },
};
