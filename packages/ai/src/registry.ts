// Provider names, and the one place that turns a name and environment variables into a Provider. Reads only the
// variables it is given, and never prints a key or a private base URL.
import Anthropic from "@anthropic-ai/sdk";
import type { Provider } from "./provider.js";
import { AnthropicProvider } from "./providers/anthropic.js";
import { ChatProvider } from "./providers/chat.js";
import { ResponsesProvider } from "./providers/responses.js";

export type Env = Record<string, string | undefined>;

export const PROVIDERS = ["anthropic", "openai", "ark", "openai-compatible"] as const;
/** A built-in provider. */
export type BuiltinProvider = (typeof PROVIDERS)[number];
/** A built-in provider, or one the user added (`CustomProviders`). */
export type ProviderName = BuiltinProvider | (string & {});

/** A provider the user adds in their settings: which API it speaks, where, and the variable holding its key. */
export interface CustomProvider {
  /** "chat": OpenAI Chat Completions (most compatible hosts). "responses": OpenAI Responses. "anthropic": Messages. */
  api: "chat" | "responses" | "anthropic";
  baseURL: string;
  /** The environment variable with the key. None for a local server that needs no key. */
  keyEnv?: string;
  /** The model when none is given. */
  model?: string;
}
/** Custom providers by name. A name may not be a built-in one's. */
export type CustomProviders = Record<string, CustomProvider>;

const custom = (name: string, providers?: CustomProviders): CustomProvider | undefined =>
  providers && !isBuiltin(name) && Object.hasOwn(providers, name) ? providers[name] : undefined;

/** Volcengine Ark's own endpoint, when ARK_BASE_URL is not set. */
export const ARK_DEFAULT_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3";

export const isBuiltin = (s: string | undefined): s is BuiltinProvider => PROVIDERS.includes(s as BuiltinProvider);
/** A built-in provider's name, or a custom one's. */
export const isProvider = (s: string | undefined, providers?: CustomProviders): s is ProviderName =>
  isBuiltin(s) || (s !== undefined && !!custom(s, providers));
/** Every provider name: the built-in ones, then the custom ones. */
export const providerNames = (providers?: CustomProviders): string[] => [...PROVIDERS, ...Object.keys(providers ?? {}).filter((n) => !isBuiltin(n))];

/** "openai/gpt-6.2-sol" → ["openai", "gpt-6.2-sol"]; a prefix that isn't a provider stays part of the id. */
export function splitModel(spec: string | undefined, providers?: CustomProviders): { provider?: ProviderName; model?: string } {
  if (!spec) return {};
  const i = spec.indexOf("/");
  const head = spec.slice(0, i);
  return i > 0 && isProvider(head, providers) ? { provider: head, model: spec.slice(i + 1) || undefined } : { model: spec };
}

/**
 * The Provider for a name; undefined for anthropic (the Agent's default, which also handles compatible
 * mode). Throws when a provider lacks what it needs.
 */
export function createProvider(name: ProviderName, env: Env, providers?: CustomProviders): Provider | undefined {
  const spec = custom(name, providers);
  if (spec) {
    const apiKey = spec.keyEnv ? env[spec.keyEnv] : undefined;
    if (spec.keyEnv && !apiKey) throw new Error(`the ${name} provider needs ${spec.keyEnv}`);
    if (spec.api === "anthropic")
      // A third-party Messages endpoint: standard fields only (compatible mode).
      return new AnthropicProvider({ client: new Anthropic({ baseURL: spec.baseURL, apiKey: apiKey ?? "none" }), compat: true });
    if (spec.api === "responses") return new ResponsesProvider({ name, baseURL: spec.baseURL, apiKey });
    return new ChatProvider({ name, baseURL: spec.baseURL, apiKey });
  }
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
  throw new Error(`unknown provider "${name}"`);
}

/** Whether a provider's key is there (a custom one without `keyEnv` needs none). */
export function hasKey(name: ProviderName, env: Env, providers?: CustomProviders): boolean {
  const spec = custom(name, providers);
  if (spec) return !spec.keyEnv || !!env[spec.keyEnv];
  if (name === "ark") return !!(env.ARK_API_KEY || env.VOLCENGINE_API_KEY);
  if (name === "openai" || name === "openai-compatible") return !!env.OPENAI_API_KEY;
  return true;
}

/** Where requests go, for display: a variable's name for keyed hosts, never a private URL. */
export function endpointLabel(name: ProviderName, env: Env, providers?: CustomProviders): string | undefined {
  if (custom(name, providers)) return `providers.${name} in config.json`;
  if (name === "ark") return env.ARK_BASE_URL ? "$ARK_BASE_URL" : ARK_DEFAULT_BASE_URL;
  if (name === "openai") return env.OPENAI_BASE_URL ? "$OPENAI_BASE_URL" : "api.openai.com";
  if (name === "openai-compatible") return "$OPENAI_BASE_URL";
  return undefined;
}
