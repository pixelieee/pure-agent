// What a conversation is given besides its tools, as the slash commands and --rpc both change it.
import { isSecretName, serverEnv, type McpServerConfig, type McpState } from "@pure-agent/mcp";
import { type HookDef, scriptsOf } from "../config/hooks.js";
import type { McpDef } from "../config/mcp.js";
import type { ModeContext } from "./context.js";

/** Whether the model can load skills now: a conversation that began without any has no tool for it. */
export const canLoadSkills = ({ session }: Pick<ModeContext, "session">): boolean => session.agent.tools.some((t) => t.name === "skill");

/** Look for the skills again. The model hears of changes before its next turn. */
export function reloadSkills({ skills, session }: Pick<ModeContext, "session" | "skills">): void {
  Object.assign(skills, skills.reload());
  session.setSkills(skills.skills);
}

/** A hook with all that an approval covers, to show it: `id` and `scripts` are there for a project's. */
export function hookRow({ hooks, session }: Pick<ModeContext, "hooks" | "session">, def: HookDef) {
  const id = hooks.id(def);
  return { ...def, ...(id ? { id, scripts: scriptsOf(def.command, session.agent.executor.cwd) } : {}), status: hooks.status(def) };
}

/** A server's address without a login or a query, which may hold a key; a mark stands where one was. */
function shownUrl(url: string): string {
  if (!URL.canParse(url)) return "(not a valid URL)";
  const u = new URL(url);
  return `${u.protocol}//${u.username || u.password ? "…@" : ""}${u.host}${u.pathname}${u.search ? "?…" : ""}`;
}

/** A project server's declaration, to show before it is approved; null for a value that looks like a credential. */
const shownDeclaration = ({ env, url, ...rest }: McpServerConfig) => ({
  ...rest,
  ...(url ? { url: shownUrl(url) } : {}),
  ...(env ? { env: Object.fromEntries(Object.entries(env).map(([name, v]) => [name, isSecretName(name) ? null : v])) } : {}),
});

/**
 * An MCP server, to show it. `id` and `declaration` are there for a project's: what one of the user's own runs may hold
 * keys, and needs no approval.
 */
export function serverRow(mcp: ModeContext["mcp"], def: McpDef) {
  const state = mcpState(mcp, def);
  const error = state === "ready" ? undefined : mcp.hub.status().find((s) => s.name === def.name)?.error;
  const { dropped } = serverEnv(def.config.env, def.scope, {});
  return {
    name: def.name,
    source: def.scope,
    file: def.file,
    transport: def.config.url ? "http" : "stdio",
    state,
    tools: mcp.hub.toolNames(def.name),
    ...(error ? { error } : {}),
    ...(dropped.length ? { droppedEnv: dropped } : {}),
    ...(def.scope === "project" ? { id: def.hash, declaration: shownDeclaration(def.config) } : {}),
  };
}

/** How a declared MCP server is: `pending` waits for the user's approval, and `off` is not started. */
export function mcpState({ set, hub }: ModeContext["mcp"], def: McpDef): Exclude<McpState, "disabled"> | "pending" | "off" {
  const status = set.status(def);
  if (status !== "starts") return status;
  const state = hub.status().find((s) => s.name === def.name)?.state ?? "disabled";
  return state === "disabled" ? "off" : state; // approved by another pure after this one started
}
