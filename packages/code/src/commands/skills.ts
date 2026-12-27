import { c, oneLine, safe } from "../common/terminal-text.js";
import { tilde } from "../config/paths.js";
import { canLoadSkills, reloadSkills } from "../modes/extensions.js";
import type { SlashCommand } from "./types.js";

const SCOPE = { project: "project", user: "yours", path: "skills.paths" } as const;

export const skills: SlashCommand = {
  name: "skills",
  args: "[reload]",
  summary: "list the skills, or look for them again",
  whileBusy: true,
  run(ctx, arg) {
    const { out } = ctx;
    if (arg && arg !== "reload") return out.print(c.red(`unknown argument "${safe(arg)}" · /skills lists them, /skills reload looks again`));
    if (arg === "reload") {
      reloadSkills(ctx);
      const n = ctx.skills.skills.length;
      out.note(
        `${n} skill${n === 1 ? "" : "s"}` +
          (n && !canLoadSkills(ctx)
            ? " · the model can load them from the next conversation (/new)"
            : " · the model hears of changes before its next turn"),
      );
    }
    const list = ctx.skills.skills;
    if (!list.length) out.print(c.gray("no skills · put SKILL.md directories in .agents/skills or ~/.agents/skills"));
    for (const s of list) {
      const off = s.enabled ? "" : " · off";
      const who = s.modelInvocable === false ? "you only" : s.userInvocable ? "" : "the model only";
      out.print(`  ${c.bold(safe(s.name))} ${c.gray(`${SCOPE[s.scope]}${who ? ` · ${who}` : ""}${off} · ${tilde(s.dir)}`)}`);
      out.print(`    ${safe(s.description.replace(/\s+/g, " ")).slice(0, 110)}`);
    }
    for (const d of ctx.skills.diagnostics) out.print(c.yellow(`  ${oneLine(d)}`));
    if (list.length) out.print(c.gray("/skill:<name> [what for] runs one now"));
  },
};
