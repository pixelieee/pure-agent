// Setting up a provider in a running session, for /provider and --rpc's `setup`: its key and endpoint
// (config/configure-provider.ts), then the session's switch to it. And the switch away from one that was removed.
import { DEFAULT_MODEL, DEFAULT_MODELS, isBuiltin, type Env } from "@pure-agent/ai";
import { configureProvider, type ProviderContext, type ProviderSetup } from "../config/configure-provider.js";
import { pureHome, tilde } from "../config/paths.js";
import { flagged, unusable } from "../config/providers.js";
import { loadConfig, saveUserConfig, userConfigFile } from "../config/settings.js";
import type { AgentSession } from "./agent-session.js";
import { NoProvider, providerProblem } from "./no-provider.js";
import { startOrAsk } from "./start.js";

/**
 * What was done, in lines that never show a key or a URL; `pick`: the provider has no default model, so one is still to
 * be picked. `unsaved`: why it could not be made the default; it is in use all the same.
 */
interface Used {
  lines: string[];
  pick: boolean;
  unsaved?: string;
}

/**
 * Switch to `model`, to the one chosen for a provider that lacked its key until now, or to a provider's default one, and
 * make it the user's default when `save` is true. With none of them, only rebuild the client if the
 * provider is in use, and ask to pick a model. Throws with a message for the user.
 */
export function useProvider(session: AgentSession, name: string, save = true, model?: string): Used {
  const waiting = providerProblem(session) !== undefined && name === session.providerName ? session.model : undefined;
  const id = model ?? waiting ?? session.providers[name]?.model ?? (isBuiltin(name) ? DEFAULT_MODELS[name] : undefined);
  if (!id) {
    // Refresh the active client before listing models when its key or endpoint just changed.
    if (name === session.providerName) session.switchModel(`${name}/${session.model}`, true);
    return { lines: [`${name}: now pick its model`], pick: true };
  }
  session.switchModel(`${name}/${id}`, true);
  const lines = [`using ${session.label}; /model picks another`];
  let unsaved: string | undefined;
  try {
    if (save) saveUserConfig(pureHome(), { provider: name, model: session.model });
  } catch (err) {
    unsaved = `cannot save ${tilde(userConfigFile(pureHome()))}: ${(err as Error).message}`;
    lines.push(unsaved);
  }
  return { lines, pick: false, unsaved };
}

/** Apply a provider's setup (see configureProvider) and switch to it. */
export function applyProviderSetup(
  r: ProviderSetup,
  deps: ProviderContext & {
    useProvider: (name: string, save: boolean) => Used;
    forgetModels?: (name: string, save: boolean) => void;
  },
): Used {
  const { lines, saved } = configureProvider(r, deps);
  deps.forgetModels?.(r.name, saved);
  const used = deps.useProvider(r.name, saved);
  return { ...used, lines: [...lines, ...used.lines] };
}

/**
 * After the provider `name` was removed (config/remove-provider.ts): when the session was using it, go on with what the
 * environment still gives it, else with the provider that `flags`, pure's own, name, else with the one that the next pure would
 * start with. When one is chosen that can't be
 * used, as PURE_PROVIDER may still name the one that is gone, the session has none and says why, as at a start. When none
 * is set up, it is left on Anthropic without credentials, which every mode takes for "not set up". Returns what the user is to be
 * told of a project's provider, as at a start.
 */
export function leaveProvider(
  session: AgentSession,
  env: Env,
  name: string,
  { flags, anthropic }: { flags: { provider?: string; model?: string }; anthropic: boolean },
): string | undefined {
  const { providers, providerName: current } = session;
  if (current !== name && !(name === "openai" && current === "openai-compatible")) return undefined;
  // While the chosen one can't be used, the session's only stands for it.
  if (providerProblem(session) === undefined && !unusable(current, { env, providers, anthropic })) {
    session.switchModel(`${current}/${session.model}`, true);
    return undefined;
  }
  const next = (): ReturnType<typeof startOrAsk> => {
    try {
      const config = { ...loadConfig(pureHome(), session.agent.executor.cwd), providers };
      return startOrAsk({ flags: true }, flagged(flags, env, config) ? flags : {}, env, config, anthropic);
    } catch (err) {
      // It would not start at all: nothing else is used in its place either.
      return { provider: "anthropic", model: DEFAULT_MODEL, why: "none", client: new NoProvider((err as Error).message) };
    }
  };
  const { provider, model, client, project } = next();
  if (client instanceof NoProvider) session.useNone({ provider, model, none: client });
  else session.switchModel(`${provider}/${model}`, true);
  return project?.says;
}
