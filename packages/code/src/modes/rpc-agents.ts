// The agents over --rpc: the list of those that a sub-agent or a swarm's worker can be, with the model and effort of each;
// giving one another model; and the user's own agents in ~/.pure/agents. A project's agents are only shown.
import { EFFORT_LEVELS, type Effort } from "@pure-agent/ai";
import { toolsByName } from "@pure-agent/core";
import { versionIn } from "../common/change-file.js";
import { pureHome } from "../config/paths.js";
import { isObject } from "../config/settings.js";
import { changeAgentSetting, forgetAgentSetting, isOwn, type OwnAgent, removeAgentFile, saveAgentFile } from "../session/agent-changes.js";
import { AGENT_MODEL } from "../session/agent-model.js";
import { AGENT_NAME, type AgentDef } from "../session/agents.js";
import type { ModeContext } from "./context.js";
import { required, type RpcMessage, type RpcRequest } from "./rpc-message.js";

/** An agent for the client. One that `save_agent` can change has the `version` of its file. */
function rowOf(agent: AgentDef) {
  const { name, description, source, file, tools, model, effort, prompt } = agent;
  const version = isOwn(pureHome(), agent) ? versionIn(agent.file) : null;
  return {
    name,
    description,
    source: source === "builtin" ? "built-in" : source,
    ...(file ? { path: file } : {}),
    ...(tools ? { tools } : {}),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(source === "user" ? { prompt: prompt ?? "" } : {}),
    ...(version ? { version } : {}),
  };
}

/** What `own` throws for an agent that could not be started; undefined when it could. */
function problemOf({ agents }: ModeContext, agent: AgentDef): string | undefined {
  try {
    agents.own(agent);
    return undefined;
  } catch (err) {
    return (err as Error).message;
  }
}

/** The `agents` line. Read anew each time: an editor, or another pure, may have changed the files. */
function agentsOf(ctx: ModeContext) {
  const { agents } = ctx;
  agents.reload();
  const unusable = agents.list.flatMap((a) => problemOf(ctx, a) ?? []);
  return { type: "agents", agents: agents.list.map(rowOf), problems: [...agents.diagnostics, ...unusable] };
}

/** The agent of that name, which must be there. */
function agentAt({ agents }: ModeContext, name: string): AgentDef {
  agents.reload();
  const agent = agents.get(name);
  if (!agent) throw new Error(`no agent named "${name}"`);
  return agent;
}

/** The same, when it is one whose file pure may write. */
function ownAt(ctx: ModeContext, name: string): AgentDef & { file: string } {
  const agent = agentAt(ctx, name);
  if (agent.source === "builtin") throw new Error(`${name} is built in: only its model and effort can be changed, with set_agent`);
  if (!isOwn(pureHome(), agent)) throw new Error(`the agent ${name} is in ${agent.file}: change it there`);
  return agent;
}

/** `model` and `effort` of a message: null removes, undefined says nothing. Throws for a value that is neither. */
function modelIn(from: Record<string, unknown>): { model?: string | null; effort?: string | null } {
  const { model, effort } = from;
  if (model !== undefined && model !== null && !(typeof model === "string" && AGENT_MODEL.test(model)))
    throw new Error('"model" is "<provider>/<id>", or null for none');
  if (effort !== undefined && effort !== null && !EFFORT_LEVELS.includes(effort as Effort))
    throw new Error(`"effort" is one of ${EFFORT_LEVELS.join(", ")}, or null for none`);
  return { ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort: effort as string | null } : {}) };
}

/** Refuse a model that can't be used, unless the agent has it already. */
function checkModel(ctx: ModeContext, next: AgentDef, was?: AgentDef): void {
  const problem = next.model === was?.model && next.effort === was?.effort ? undefined : problemOf(ctx, next);
  if (problem) throw new Error(problem);
}

const FIELDS = ["name", "description", "tools", "prompt", "model", "effort"];

/** The `agent` of a save_agent line, as its file can hold it. */
function agentIn({ agent }: RpcMessage): OwnAgent {
  if (!isObject(agent)) throw new Error('save_agent needs an object "agent"');
  const other = Object.keys(agent).find((k) => !FIELDS.includes(k));
  if (other) throw new Error(`"agent" has no field "${other}": it has ${FIELDS.join(", ")}`);
  const { name, description, prompt } = agent;
  const tools = agent.tools ?? undefined;
  if (typeof name !== "string" || !AGENT_NAME.test(name))
    throw new Error('the "name" of an agent has lowercase letters, digits, - and _, at most 40');
  if (typeof description !== "string" || !description.trim()) throw new Error('an agent needs a "description": the model chooses it by that');
  if (typeof prompt !== "string") throw new Error('an agent needs a string "prompt"');
  if (tools !== undefined && !(Array.isArray(tools) && tools.every((t) => typeof t === "string" && Object.hasOwn(toolsByName, t))))
    throw new Error(`"tools" is a list of ${Object.keys(toolsByName).join(", ")}`);
  const { model, effort } = modelIn(agent);
  return { name, description, prompt, ...(tools ? { tools } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
}

/** The `version` of the file that the client goes by; undefined when it does not say. */
function versionOfFile({ type, version }: RpcMessage): string | undefined {
  if (version === undefined || typeof version === "string") return version;
  throw new Error(`${String(type)} takes as "version" what the list gave`);
}

/** The requests about agents. Also while a task runs. */
export const AGENT_REQUESTS: Record<string, RpcRequest> = {
  agents: { run: agentsOf },

  set_agent: {
    run(ctx, msg) {
      const agent = agentAt(ctx, required(msg, "name"));
      const change = modelIn(msg);
      if (!Object.keys(change).length) throw new Error('set_agent needs "model" or "effort"');
      if (agent.source === "project") throw new Error(`${agent.name} is this project's agent (${agent.file}): it runs on the session's model`);
      const { model = agent.model, effort = agent.effort } = change;
      checkModel(ctx, { ...agent, model: model ?? undefined, effort: effort ?? undefined }, agent);
      changeAgentSetting(pureHome(), agent.name, change);
      return agentsOf(ctx);
    },
  },

  save_agent: {
    run(ctx, msg) {
      const [agent, version] = [agentIn(msg), versionOfFile(msg)];
      const was = msg.name === undefined ? undefined : ownAt(ctx, required(msg, "name"));
      if (!was) ctx.agents.reload();
      const taken = agent.name === was?.name ? undefined : ctx.agents.get(agent.name);
      if (taken) throw new Error(`there is an agent named ${agent.name} already${taken.file ? ` (${taken.file})` : ", built in"}`);
      checkModel(ctx, { ...agent, source: "user" }, was);
      const home = pureHome();
      saveAgentFile(home, agent, was, version);
      // The file says it all now: what the setting said of either name would go before it.
      for (const name of new Set([agent.name, was?.name])) if (name) forgetAgentSetting(home, name);
      return agentsOf(ctx);
    },
  },

  remove_agent: {
    run(ctx, msg) {
      const { name, file } = ownAt(ctx, required(msg, "name"));
      removeAgentFile(file, versionOfFile(msg));
      forgetAgentSetting(pureHome(), name);
      return agentsOf(ctx);
    },
  },
};
