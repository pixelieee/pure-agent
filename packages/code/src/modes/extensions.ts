// What a conversation is given besides its tools, as the slash commands and --rpc both change it.
import type { McpState } from "@pure-agent/mcp";
import type { McpDef } from "../config/mcp.js";
import type { ModeContext } from "./context.js";

/** Whether the model can load skills now: a conversation that began without any has no tool for it. */
export const canLoadSkills = ({ session }: Pick<ModeContext, "session">): boolean => session.agent.tools.some((t) => t.name === "skill");

/** Look for the skills again. The model hears of changes before its next turn. */
export function reloadSkills({ skills, session }: Pick<ModeContext, "session" | "skills">): void {
  Object.assign(skills, skills.reload());
  session.setSkills(skills.skills);
}

/** How a declared MCP server is: `pending` waits for the user's approval, and `off` is not started. */
export function mcpState({ set, hub }: ModeContext["mcp"], def: McpDef): Exclude<McpState, "disabled"> | "pending" | "off" {
  const status = set.status(def);
  if (status !== "starts") return status;
  const state = hub.status().find((s) => s.name === def.name)?.state ?? "disabled";
  return state === "disabled" ? "off" : state; // approved by another pure after this one started
}
