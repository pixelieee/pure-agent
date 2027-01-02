// The model and the effort that an agent has of its own (agents.ts), as this session can use them: for a sub-agent's
// fork, and for the command line of a swarm's worker. What can't be used is an error that names the agent.
import { AnthropicProvider, createProvider, EFFORT_LEVELS, fitEffort, resolveModel, splitModel, type Effort } from "@pure-agent/ai";
import { ToolError, type AgentOptions } from "@pure-agent/core";
import { unusable } from "../config/providers.js";
import type { AgentSession } from "./agent-session.js";
import type { AgentDef } from "./agents.js";

/** What an agent runs on when it is not the session's model at the session's effort. */
export interface AgentModel {
  /** `provider/model`. */
  label: string;
  /** The level sent: the one asked for, or the nearest that the model takes, as far as the lists say. */
  effort: Effort;
  /** What a fork of the session's agent gets for it. */
  options: Pick<AgentOptions, "model" | "effort" | "provider" | "compaction">;
}

/** What is used of the session. */
type Session = Pick<AgentSession, "label" | "effort" | "compat" | "env" | "providers" | "modelInfo">;

/** A model as an agent names it: with its provider, as in `openai/gpt-6.3-astra`. */
export const AGENT_MODEL = /^[\w-]+\/\S+$/;

/**
 * The model of an agent that has one, or an effort, of its own; undefined for the others. An agent with a model alone gets
 * the session's effort. Connects to nothing. Throws when the provider is not there or lacks its key, and for an effort
 * that is none, with a message for the user. `anthropic` says whether
 * there are credentials for it; `compaction` is the session's setting, whose window is another model's.
 */
export function agentModel(
  { name, model: spec, effort: level }: Pick<AgentDef, "name" | "model" | "effort">,
  session: Session,
  { anthropic, compaction }: { anthropic: () => boolean; compaction?: AgentOptions["compaction"] },
): AgentModel | undefined {
  if (level !== undefined && !EFFORT_LEVELS.includes(level as Effort))
    throw new ToolError(`The agent ${name} can't use its effort ${level}: it must be one of ${EFFORT_LEVELS.join(", ")}`);
  if (spec === undefined) {
    if (level === undefined) return undefined;
    const effort = fitEffort(level as Effort, session.modelInfo()?.efforts);
    return { label: session.label, effort, options: { effort } };
  }
  const cannot = (why: string) => new ToolError(`The agent ${name} can't use its model ${spec}: ${why}`);
  if (!AGENT_MODEL.test(spec)) throw cannot(`it needs its provider before it, as in openai/${spec}`);
  const { provider, model: id } = splitModel(spec, session.providers);
  if (!provider || !id) throw cannot(`there is no provider ${spec.split("/")[0]}`);
  const gap = unusable(provider, { env: session.env, providers: session.providers, anthropic: anthropic() });
  if (gap) throw cannot(gap.why);
  const model = provider === "anthropic" ? resolveModel(id) : id;
  let api: AgentOptions["provider"];
  try {
    api = createProvider(provider, session.env, session.providers) ?? new AnthropicProvider({ compat: session.compat });
  } catch (err) {
    throw cannot((err as Error).message);
  }
  const effort = fitEffort((level as Effort | undefined) ?? session.effort, session.modelInfo(provider, model)?.efforts);
  const window = () => session.modelInfo(provider, model)?.contextWindow;
  return {
    label: `${provider}/${model}`,
    effort,
    options: { model, effort, provider: api, compaction: compaction === false ? false : { ...compaction, contextWindow: window } },
  };
}
