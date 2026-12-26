// What a conversation is given besides its tools, as the slash commands and --rpc both change it.
import type { ModeContext } from "./context.js";

/** Whether the model can load skills now: a conversation that began without any has no tool for it. */
export const canLoadSkills = ({ session }: Pick<ModeContext, "session">): boolean => session.agent.tools.some((t) => t.name === "skill");

/** Look for the skills again. The model hears of changes before its next turn. */
export function reloadSkills({ skills, session }: Pick<ModeContext, "session" | "skills">): void {
  Object.assign(skills, skills.reload());
  session.setSkills(skills.skills);
}
