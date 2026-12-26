// The entries of the slash menu under the input box: pure's commands, then the skills that the user can run.
import type { Skill } from "@pure-agent/core";
import type { SlashCommand } from "@pure-agent/tui";
import { COMMANDS } from "../../commands/index.js";
import { safe } from "../../common/terminal-text.js";

/** A skill as the menu needs it; `userInvocable: false` is one for the model only. */
export type MenuSkill = Pick<Skill, "name" | "description"> & { userInvocable?: boolean };

/** Every entry: the commands, and `/skill:<name>` for each skill. A name that can't be shown as it is is left out. */
export function menuEntries(skills: readonly MenuSkill[]): SlashCommand[] {
  const commands = COMMANDS.map((c) => ({ name: c.name, args: c.args, description: c.summary, ...(c.aliases ? { aliases: c.aliases } : {}) }));
  const usable = skills.filter((s) => s.userInvocable !== false && safe(s.name) === s.name);
  return [...commands, ...usable.map((s) => ({ name: `skill:${s.name}`, description: safe(s.description.replace(/\s+/g, " ")) }))];
}
