// What pure needs to start, from the flags, the environment and the settings. Each check throws a message for the user.
// main.ts exits with it; over --rpc, `settings` lists it and `save_settings` refuses what it would stop at.
import { createProvider, EFFORT_LEVELS, resolveModel, type Effort, type Env, type Provider } from "@pure-agent/ai";
import type { Hook } from "@pure-agent/core";
import { type Selection, startProvider } from "../config/providers.js";
import type { PureConfig } from "../config/settings.js";
import { repeatGuard } from "./repeat-guard.js";

/** The effort to start with. */
export function startEffort(flag: string | undefined, env: Env, config: PureConfig): Effort {
  const effort = (flag ?? (env.PURE_EFFORT || config.effort) ?? "high") as Effort;
  if (EFFORT_LEVELS.includes(effort)) return effort;
  const from = flag ? "--effort" : env.PURE_EFFORT ? "PURE_EFFORT" : "effort in the config file";
  throw new Error(`${from} must be one of ${EFFORT_LEVELS.join(", ")} (got "${effort}")`);
}

/** The hooks of the repeat guard; none when it is turned off. */
export const startGuard = (config: PureConfig): Hook[] => (config.repeatGuard === false ? [] : repeatGuard(config.repeatGuard));

/** The provider and the model to start with; `client` is undefined for anthropic, the agent's default. Connects to nothing. */
export function startModel(
  flags: { provider?: string; model?: string },
  env: Env,
  config: PureConfig,
  anthropicCredentials: boolean,
): Selection & { model: string; client?: Provider } {
  const sel = startProvider(flags, env, config, anthropicCredentials);
  if (!sel.model) throw new Error(`the ${sel.provider} provider needs a model: -m <id>`);
  const model = sel.provider === "anthropic" ? resolveModel(sel.model) : sel.model;
  return { ...sel, model, client: createProvider(sel.provider, env, config.providers) };
}
