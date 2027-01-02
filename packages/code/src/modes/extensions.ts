// What a conversation is given besides its tools, as the slash commands and --rpc both change it.
import path from "node:path";
import { defaultHookShell } from "@pure-agent/core";
import { type McpState, serverEnv, toolPrefix } from "@pure-agent/mcp";
import type { HookDef } from "../config/hooks.js";
import { hubServers, type McpDef, type McpStatus } from "../config/mcp.js";
import { enabledSkills } from "../config/skills.js";
import type { ModeContext } from "./context.js";

/** Whether the model can load skills now: a conversation that began without any has no tool for it. */
export const canLoadSkills = ({ session }: Pick<ModeContext, "session">): boolean => session.agent.tools.some((t) => t.name === "skill");

/** Look for the skills again. The model hears of changes before its next turn. */
export function reloadSkills({ skills, session }: Pick<ModeContext, "session" | "skills">): void {
  Object.assign(skills, skills.reload());
  session.setSkills(enabledSkills(skills));
}

/**
 * A hook, to show it: a project's with the `scripts` that an approval covers, and without an `id` when it names too much to
 * check; on Windows with the `defaultShell` of a command that names no shell.
 */
export function hookRow({ hooks, session }: Pick<ModeContext, "hooks" | "session">, def: HookDef) {
  const id = hooks.id(def);
  const scripts = id && def.source === "project" && hooks.covers(def).map((file) => path.resolve(session.agent.executor.cwd, file));
  const defaultShell = def.source !== "claude" && typeof def.command === "string" && !def.shell ? defaultHookShell() : undefined;
  return { ...def, ...(defaultShell ? { defaultShell } : {}), ...(id ? { id } : {}), ...(scripts ? { scripts } : {}), status: hooks.status(def) };
}

/** Where an address leads: written, a host may look like another one (`https://good.example@evil.example`, or its letters). */
const hostOf = (url: string | undefined): { host?: string } => (url && URL.canParse(url) ? { host: new URL(url).host } : {});

/** What a server runs, to show it. */
interface ServerRuns {
  declaration: Partial<McpDef["config"]>;
  /** For a project's: what an approval names it by, and where its address leads. */
  id?: string;
  host?: string;
  /** For one of the user's own: the names of what its declaration sets there. */
  envNames?: string[];
  headerNames?: string[];
}

/**
 * A project's server came with the repository, and every value of its declaration counts for what is approved. One of the
 * user's own needs no approval: of its environment and headers, which are there for keys, only the names are given.
 */
function runsOf({ scope, config, declared, hash }: McpDef): ServerRuns {
  if (scope === "project") return { id: hash, declaration: config, ...hostOf(config.url) };
  const { env, headers, ...declaration } = declared;
  return { declaration, envNames: Object.keys(env ?? {}), headerNames: Object.keys(headers ?? {}) };
}

/** An MCP server, to show it: how it is, and what it runs. */
export function serverRow(mcp: ModeContext["mcp"], def: McpDef) {
  const state = mcpState(mcp, def);
  const error = def.why ?? (state === "ready" ? undefined : mcp.hub.status().find((s) => s.name === def.name)?.error);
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
    ...runsOf(def),
  };
}

/**
 * Read the declarations of the MCP servers again and go by them. The list and the tools are right at once: a server that is
 * gone, turned off or declared otherwise has none, and the model hears of it before its next turn. Resolves when each server
 * has closed, connected or failed; never rejects.
 */
export function reloadMcp(ctx: Pick<ModeContext, "mcp" | "forgetTools">): Promise<void> {
  ctx.mcp.set.replace(ctx.mcp.load());
  return applyMcp(ctx);
}

/** Close the servers that are not to run by what is declared and approved now, and start those that are; see reloadMcp. */
export function applyMcp({ mcp, forgetTools }: Pick<ModeContext, "mcp" | "forgetTools">): Promise<void> {
  const { servers, ...about } = hubServers(mcp.set);
  const { closed, done } = mcp.hub.replace(servers, about);
  mcp.since = Date.now();
  for (const name of closed) forgetTools(toolPrefix(name));
  return done;
}

/** Why a server that does not start can't be connected again either. */
export const notStarted = ({ name, why }: McpDef, status: Exclude<McpStatus, "starts">): string => {
  if (why) return `the MCP server ${name} can't be started as it is declared: ${why}`;
  return status === "off" ? `the MCP server ${name} is turned off` : `the MCP server ${name} waits for approval`;
};

/**
 * How a declared MCP server is: `pending` waits for the user's approval, and `off` is not started. One that still runs here after
 * another pure took its approval back is as it is: only a reload closes it.
 */
export function mcpState({ set, hub }: ModeContext["mcp"], def: McpDef): Exclude<McpState, "disabled"> | "pending" | "off" {
  const status = set.status(def);
  const state = hub.status().find((s) => s.name === def.name)?.state ?? "disabled";
  if (status === "off" || (status === "pending" && !["connecting", "ready", "disconnected"].includes(state))) return status;
  return state === "disabled" ? "off" : state; // approved by another pure after this one started
}
