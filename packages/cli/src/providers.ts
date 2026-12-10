// Which model API to use, and with what model. Reads only whether variables are set, except the key and base
// URL handed to the provider; never prints them. No other I/O, so it can be tested on its own.
import { ChatProvider, DEFAULT_MODEL, ResponsesProvider, type ModelInfo, type Provider } from "@pure-agent/core";

type Env = Record<string, string | undefined>;

export const PROVIDERS = ["anthropic", "openai", "ark", "openai-compatible"] as const;
export type ProviderName = (typeof PROVIDERS)[number];

/** Defaults, from probing each API (Dec 2026): OpenAI's named flagship; on Ark, DeepSeek V4 Pro. */
export const DEFAULT_MODELS: Record<ProviderName, string | undefined> = {
  anthropic: DEFAULT_MODEL,
  openai: "gpt-6.2-astra",
  ark: "deepseek-v4-pro",
  "openai-compatible": undefined, // depends on the host: -m is required
};

/** Volcengine Ark's own endpoint, when ARK_BASE_URL is not set. */
export const ARK_DEFAULT_BASE_URL = "https://ark.cn-beijing.volces.com/api/v3";

const isProvider = (s: string | undefined): s is ProviderName => PROVIDERS.includes(s as ProviderName);

/** "openai/gpt-6.2-sol" → ["openai", "gpt-6.2-sol"]; a prefix that isn't a provider stays part of the id. */
export function splitModel(spec: string | undefined): { provider?: ProviderName; model?: string } {
  if (!spec) return {};
  const i = spec.indexOf("/");
  const head = spec.slice(0, i);
  return i > 0 && isProvider(head) ? { provider: head, model: spec.slice(i + 1) || undefined } : { model: spec };
}

export interface Selection {
  provider: ProviderName;
  /** Undefined only for openai-compatible without -m. */
  model?: string;
  /** Why this provider: "--provider", "-m openai/…", "PURE_PROVIDER", "ARK_API_KEY and ARK_BASE_URL", ... */
  why: string;
}

/**
 * The provider and model. Flags win over the environment: --provider, then a provider prefix on -m, then
 * PURE_PROVIDER, then a prefix on PURE_MODEL. With none of those, the credentials decide: Anthropic's (key,
 * token or `ant` profile; `anthropicCredentials`), else ARK_API_KEY (ARK_BASE_URL defaults to Volcengine's
 * endpoint), else OPENAI_API_KEY, else Anthropic (which then reports the missing credentials). An unprefixed
 * PURE_MODEL is for the provider the environment picks, so it doesn't follow --provider elsewhere. Throws on an
 * unknown or conflicting provider.
 */
export function selectProvider(flags: { provider?: string; model?: string }, env: Env, anthropicCredentials: boolean): Selection {
  const fromFlag = splitModel(flags.model);
  const fromEnv = splitModel(env.PURE_MODEL || undefined);
  for (const [name, value] of [["--provider", flags.provider], ["PURE_PROVIDER", env.PURE_PROVIDER]] as const)
    if (value && !isProvider(value)) throw new Error(`${name} must be one of ${PROVIDERS.join(", ")} (got "${value}")`);
  if (flags.provider && fromFlag.provider && flags.provider !== fromFlag.provider)
    throw new Error(`--provider ${flags.provider} and -m ${flags.model} name different providers`);

  // What the environment alone picks; flags may then pick another.
  let detected: [ProviderName, string];
  if (env.PURE_PROVIDER) detected = [env.PURE_PROVIDER as ProviderName, "PURE_PROVIDER"];
  else if (fromEnv.provider) detected = [fromEnv.provider, `PURE_MODEL ${fromEnv.provider}/…`];
  else if (anthropicCredentials) detected = ["anthropic", "Anthropic credentials"];
  else if (env.ARK_API_KEY || env.VOLCENGINE_API_KEY) detected = ["ark", env.ARK_API_KEY ? "ARK_API_KEY" : "VOLCENGINE_API_KEY"];
  else if (env.OPENAI_API_KEY) detected = ["openai", "OPENAI_API_KEY"];
  else detected = ["anthropic", "default"];
  const [provider, why]: [ProviderName, string] = flags.provider
    ? [flags.provider as ProviderName, "--provider"]
    : fromFlag.provider
      ? [fromFlag.provider, `-m ${fromFlag.provider}/…`]
      : detected;

  // A model from the environment applies to the provider it names, or, unprefixed, to the one the environment picks.
  const envModel = (fromEnv.provider ?? detected[0]) === provider ? fromEnv.model : undefined;
  const model = fromFlag.model ?? envModel ?? (provider === "anthropic" ? env.ANTHROPIC_MODEL || undefined : undefined) ?? DEFAULT_MODELS[provider];
  return { provider, model, why };
}

/**
 * The Provider for a selection; undefined for anthropic (the Agent's default, which also handles compatible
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

/** Where requests go, for the banner and /status: a variable's name for keyed hosts, never a private URL. */
export function endpointLabel(name: ProviderName, env: Env): string | undefined {
  if (name === "ark") return env.ARK_BASE_URL ? "$ARK_BASE_URL" : ARK_DEFAULT_BASE_URL;
  if (name === "openai") return env.OPENAI_BASE_URL ? "$OPENAI_BASE_URL" : "api.openai.com";
  if (name === "openai-compatible") return "$OPENAI_BASE_URL";
  return undefined;
}

/** Models grouped by family (the vendor or generation), families and models in a stable order. For pickers. */
export function groupModels(models: readonly ModelInfo[]): { family: string; models: ModelInfo[] }[] {
  const groups = new Map<string, ModelInfo[]>();
  for (const m of models) {
    const f = m.family ?? "other";
    if (!groups.has(f)) groups.set(f, []);
    groups.get(f)!.push(m);
  }
  // Newest family first where the API dates its models (OpenAI); otherwise by name.
  const newest = (ms: ModelInfo[]) => Math.max(0, ...ms.map((m) => m.created ?? 0));
  return [...groups]
    .map(([family, ms]) => ({ family, models: ms }))
    .sort((a, b) => newest(b.models) - newest(a.models) || a.family.localeCompare(b.family));
}

/** 1048576 → "1M", 262144 → "256k". */
export const tokens = (n: number): string => (n >= 1 << 20 && n % (1 << 20) === 0 ? `${n / (1 << 20)}M` : n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1024)}k`);

/** One line per model, under a line per family: id, context window, effort levels. */
export function modelLines(models: readonly ModelInfo[], current?: string): string[] {
  const lines: string[] = [];
  const width = Math.max(0, ...models.map((m) => m.id.length));
  for (const g of groupModels(models)) {
    lines.push(g.family);
    for (const m of g.models) {
      const effort = m.reasoning === false ? "no reasoning" : m.efforts?.length ? `effort ${m.efforts.join("/")}` : "";
      const facts = [m.contextWindow ? `${tokens(m.contextWindow)} context` : "", effort].filter(Boolean).join(" · ");
      lines.push(`${m.id === current ? "* " : "  "}${m.id.padEnd(width)}  ${facts}`.trimEnd());
    }
  }
  return lines;
}
