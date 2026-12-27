// Provider names, and the one place that turns a name and environment variables into a Provider. Goes only by the
// variables it is given, and never prints a key or a private base URL.
import Anthropic from "@anthropic-ai/sdk";
import type { Provider } from "./provider.js";
import { AnthropicProvider } from "./providers/anthropic.js";
import { ChatProvider } from "./providers/chat.js";
import { NO_KEY } from "./providers/redact.js";
import { ResponsesProvider } from "./providers/responses.js";

export type Env = Record<string, string | undefined>;

export const PROVIDERS = ["anthropic", "openai", "openai-compatible"] as const;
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
 * The SDK's client for a provider of the user's own, which gets its own key and nothing else. The SDK adds the headers of
 * ANTHROPIC_CUSTOM_HEADERS to every client it makes; they are for Anthropic, so the variable is away for that moment.
 * Don't call withOptions() on it: that makes a new client, which reads the variable again.
 */
function ownClient(options: { baseURL: string; apiKey: string; maxRetries?: number }): Anthropic {
  const headers = process.env.ANTHROPIC_CUSTOM_HEADERS;
  delete process.env.ANTHROPIC_CUSTOM_HEADERS;
  try {
    return new Anthropic({ ...options, authToken: null });
  } finally {
    if (headers !== undefined) process.env.ANTHROPIC_CUSTOM_HEADERS = headers;
  }
}

/**
 * The Provider for a name; undefined for anthropic (the Agent's default, which also handles compatible
 * mode). Throws when a provider lacks what it needs. `maxRetries`: retries of one request, else each provider's own number.
 */
export function createProvider(
  name: ProviderName,
  env: Env,
  providers?: CustomProviders,
  { maxRetries }: { maxRetries?: number } = {},
): Provider | undefined {
  const retries = maxRetries === undefined ? {} : { maxRetries };
  const spec = custom(name, providers);
  if (spec) {
    const apiKey = spec.keyEnv ? env[spec.keyEnv] : undefined;
    if (spec.keyEnv && !apiKey) throw new Error(`the ${name} provider needs ${spec.keyEnv}`);
    if (spec.api === "anthropic")
      // A third-party Messages endpoint: standard fields only (compatible mode).
      return new AnthropicProvider({
        name,
        client: ownClient({ baseURL: spec.baseURL, apiKey: apiKey ?? NO_KEY, ...retries }),
        compat: true,
        hideAddress: true,
      });
    if (spec.api === "responses") return new ResponsesProvider({ name, baseURL: spec.baseURL, apiKey, ...retries });
    return new ChatProvider({ name, baseURL: spec.baseURL, apiKey, ...retries });
  }
  switch (name) {
    case "anthropic":
      return undefined;
    case "openai":
      if (!env.OPENAI_API_KEY) throw new Error("the openai provider needs OPENAI_API_KEY");
      return new ResponsesProvider({ apiKey: env.OPENAI_API_KEY, ...(env.OPENAI_BASE_URL ? { baseURL: env.OPENAI_BASE_URL } : {}), ...retries });
    case "openai-compatible":
      if (!env.OPENAI_BASE_URL) throw new Error("the openai-compatible provider needs OPENAI_BASE_URL (and usually OPENAI_API_KEY)");
      return new ChatProvider({ baseURL: env.OPENAI_BASE_URL, apiKey: env.OPENAI_API_KEY, ...retries });
  }
  throw new Error(`unknown provider "${name}"`);
}

/** The API formats a provider can speak, by name. */
export const API_NAMES: Record<CustomProvider["api"], string> = {
  chat: "OpenAI Chat Completions",
  responses: "OpenAI Responses",
  anthropic: "Anthropic Messages",
};

/** The API format a provider speaks: a custom one's `api`, or the built-in one's own. */
export function apiOf(name: ProviderName, providers?: CustomProviders): CustomProvider["api"] {
  return custom(name, providers)?.api ?? (name === "anthropic" ? "anthropic" : name === "openai" ? "responses" : "chat");
}

/** Whether a provider's key is there (a custom one without `keyEnv` needs none). */
export function hasKey(name: ProviderName, env: Env, providers?: CustomProviders): boolean {
  const spec = custom(name, providers);
  if (spec) return !spec.keyEnv || !!env[spec.keyEnv];
  if (name === "openai" || name === "openai-compatible") return !!env.OPENAI_API_KEY;
  return true;
}

/** Where requests go, for display: a variable's name for keyed hosts, never a private URL. */
export function endpointLabel(name: ProviderName, env: Env, providers?: CustomProviders): string | undefined {
  if (custom(name, providers)) return `providers.${name} in config.json`;
  if (name === "openai") return env.OPENAI_BASE_URL ? "$OPENAI_BASE_URL" : "api.openai.com";
  if (name === "openai-compatible") return "$OPENAI_BASE_URL";
  return undefined;
}
