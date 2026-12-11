// Provider names, and the one place that turns a name and environment variables into a Provider. Reads only the
// variables it is given, and never prints a key or a private base URL.
import type { Provider } from "./provider.js";
import { ChatProvider } from "./providers/chat.js";
import { ResponsesProvider } from "./providers/responses.js";

export type Env = Record<string, string | undefined>;

export const PROVIDERS = ["anthropic", "openai", "ark", "openai-compatible"] as const;
export type ProviderName = (typeof PROVIDERS)[number];

/** Volcengine Ark's own endpoint, when ARK_BASE_URL is not set. */
export const ARK_DEFAULT_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3";

export const isProvider = (s: string | undefined): s is ProviderName => PROVIDERS.includes(s as ProviderName);

/** "openai/gpt-6.2-sol" → ["openai", "gpt-6.2-sol"]; a prefix that isn't a provider stays part of the id. */
export function splitModel(spec: string | undefined): { provider?: ProviderName; model?: string } {
  if (!spec) return {};
  const i = spec.indexOf("/");
  const head = spec.slice(0, i);
  return i > 0 && isProvider(head) ? { provider: head, model: spec.slice(i + 1) || undefined } : { model: spec };
}

/**
 * The Provider for a name; undefined for anthropic (the Agent's default, which also handles compatible
 * mode). Throws when a provider lacks what it needs.
 */
export function createProvider(name: ProviderName, env: Env): Provider | undefined {
  switch (name) {
    case "anthropic":
      return undefined;
    case "openai":
      if (!env.OPENAI_API_KEY) throw new Error("the openai provider needs OPENAI_API_KEY");
      return new ResponsesProvider({ apiKey: env.OPENAI_API_KEY, ...(env.OPENAI_BASE_URL ? { baseURL: env.OPENAI_BASE_URL } : {}) });
    case "ark": {
      const apiKey = env.ARK_API_KEY || env.VOLCENGINE_API_KEY;
      if (!apiKey) throw new Error("the ark provider needs ARK_API_KEY (or VOLCENGINE_API_KEY)");
      return new ChatProvider({ name: "ark", baseURL: env.ARK_BASE_URL || ARK_DEFAULT_BASE_URL, apiKey });
    }
    case "openai-compatible":
      if (!env.OPENAI_BASE_URL) throw new Error("the openai-compatible provider needs OPENAI_BASE_URL (and usually OPENAI_API_KEY)");
      return new ChatProvider({ baseURL: env.OPENAI_BASE_URL, apiKey: env.OPENAI_API_KEY });
  }
}

/** Where requests go, for display: a variable's name for keyed hosts, never a private URL. */
export function endpointLabel(name: ProviderName, env: Env): string | undefined {
  if (name === "ark") return env.ARK_BASE_URL ? "$ARK_BASE_URL" : ARK_DEFAULT_BASE_URL;
  if (name === "openai") return env.OPENAI_BASE_URL ? "$OPENAI_BASE_URL" : "api.openai.com";
  if (name === "openai-compatible") return "$OPENAI_BASE_URL";
  return undefined;
}
