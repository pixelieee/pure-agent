// Setting up a provider in a running session, for /provider and --rpc's `setup`: its key and endpoint
// (config/configure-provider.ts), then the session's switch to it.
import { DEFAULT_MODELS, isBuiltin } from "@pure-agent/ai";
import { configureProvider, type ProviderContext, type ProviderSetup } from "../config/configure-provider.js";
import { pureHome, tilde } from "../config/paths.js";
import { saveUserConfig, userConfigFile } from "../config/settings.js";
import type { AgentSession } from "./agent-session.js";
import { providerProblem } from "./no-provider.js";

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
