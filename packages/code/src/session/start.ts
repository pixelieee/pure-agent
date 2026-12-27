// What pure needs to start, from the flags, the environment and the settings. Each check throws a message for the user.
// main.ts exits with it; over --rpc, `settings` lists it and `save_settings` refuses what it would stop at.
import { createProvider, DEFAULT_MODELS, EFFORT_LEVELS, resolveModel, type Effort, type Env, type Provider } from "@pure-agent/ai";
import type { Hook } from "@pure-agent/core";
import { ChosenProviderError, type Selection, startProvider } from "../config/providers.js";
import type { PureConfig } from "../config/settings.js";
import { NoProvider } from "./no-provider.js";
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

/**
 * startModel() for a pure that can be told of another provider, by the terminal's setup or an --rpc client: when the chosen one can't
 * be used, `client` is a NoProvider that knows why; `provider` and `model` are the chosen ones where they are known. `flags` false: one that a flag names is an error all the same, as for a
 * client, which gave the flag itself.
 */
export function startOrAsk(asks: { flags: boolean }, ...args: Parameters<typeof startModel>): ReturnType<typeof startModel> {
  try {
    return startModel(...args);
  } catch (err) {
    if (!(err instanceof ChosenProviderError) || (err.by === "flag" && !asks.flags)) throw err;
    const { provider = "anthropic", model = DEFAULT_MODELS.anthropic! } = err.wanted?.model ? err.wanted : {};
    return { provider, model, why: "none", client: new NoProvider(err.message) };
  }
}
