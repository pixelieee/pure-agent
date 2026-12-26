// Which model API to use, and with what model, from flags and the environment; and the model list as text.
// Reads only whether variables are set; never prints them. No other I/O, so it can be tested on its own.
import {
  DEFAULT_MODELS,
  isBuiltin,
  hasKey,
  isProvider,
  providerNames,
  splitModel,
  type CustomProviders,
  type Env,
  type ModelInfo,
  type ProviderName,
} from "@pure-agent/ai";
import type { PureConfig } from "./settings.js";

export interface Selection {
  provider: ProviderName;
  /** Undefined only for openai-compatible without -m. */
  model?: string;
  /** Why this provider: "--provider", "-m openai/…", "PURE_PROVIDER", "OPENAI_API_KEY", "settings", ... */
  why: string;
  /** The setting that gave the provider, when a settings file did: its own, or a prefix on the saved model. */
  setting?: "provider" | "model";
  /** The variable that gave the model; absent when a flag did, or nothing. */
  modelFrom?: "PURE_MODEL" | "ANTHROPIC_MODEL";
}

/**
 * The provider and model. Flags win over the environment: --provider, then a provider prefix on -m, then
 * PURE_PROVIDER, then a prefix on PURE_MODEL. With none of those, the credentials decide: Anthropic's (key,
 * token or `ant` profile; `anthropicCredentials`), else OPENAI_API_KEY, else Anthropic (which then reports the missing credentials). An unprefixed
 * PURE_MODEL is for the provider the environment picks, so it doesn't follow --provider elsewhere. Throws on an
 * unknown or conflicting provider. `providers` adds the user's own (settings' `providers`), chosen only by name.
 */
export function selectProvider(
  flags: { provider?: string; model?: string },
  env: Env,
  anthropicCredentials: boolean,
  providers?: CustomProviders,
): Selection {
  const fromFlag = splitModel(flags.model, providers);
  const fromEnv = splitModel(env.PURE_MODEL || undefined, providers);
  for (const [name, value] of [
    ["--provider", flags.provider],
    ["PURE_PROVIDER", env.PURE_PROVIDER],
  ] as const)
    if (value && !isProvider(value, providers)) throw new Error(`${name} must be one of ${providerNames(providers).join(", ")} (got "${value}")`);
  if (flags.provider && fromFlag.provider && flags.provider !== fromFlag.provider)
    throw new Error(`--provider ${flags.provider} and -m ${flags.model} name different providers`);

  // What the environment alone picks; flags may then pick another.
  let detected: [ProviderName, string];
  if (env.PURE_PROVIDER) detected = [env.PURE_PROVIDER as ProviderName, "PURE_PROVIDER"];
  else if (fromEnv.provider) detected = [fromEnv.provider, `PURE_MODEL ${fromEnv.provider}/…`];
  else if (anthropicCredentials) detected = ["anthropic", "Anthropic credentials"];
  else if (env.OPENAI_API_KEY) detected = ["openai", "OPENAI_API_KEY"];
  else detected = ["anthropic", "default"];
  const [provider, why]: [ProviderName, string] = flags.provider
    ? [flags.provider as ProviderName, "--provider"]
    : fromFlag.provider
      ? [fromFlag.provider, `-m ${fromFlag.provider}/…`]
      : detected;

  // A model from the environment applies to the provider it names, or, unprefixed, to the one the environment picks.
  const envModel = (fromEnv.provider ?? detected[0]) === provider ? fromEnv.model : undefined;
  if (fromFlag.model) return { provider, model: fromFlag.model, why };
  if (envModel) return { provider, model: envModel, why, modelFrom: "PURE_MODEL" };
  if (provider === "anthropic" && env.ANTHROPIC_MODEL) return { provider, model: env.ANTHROPIC_MODEL, why, modelFrom: "ANTHROPIC_MODEL" };
  return { provider, model: defaultModel(provider, providers), why };
}

/**
 * The provider and model of the settings, as far as they count: only while the provider's key is there (a key given for
 * one session in the setup is gone next time).
 */
export function savedDefault({ provider, model, providers }: PureConfig, env: Env): Pick<PureConfig, "provider" | "model"> {
  return provider && (!isProvider(provider, providers) || !hasKey(provider, env, providers)) ? {} : { provider, model };
}

/** Why the saved provider does not count now, in words for the user; undefined when it does, or when none is saved. */
export function whyNotSaved(config: PureConfig, env: Env): string | undefined {
  const { provider, providers, notes } = config;
  if (!provider || savedDefault(config, env).provider) return undefined;
  const why = isProvider(provider, providers)
    ? `${providers?.[provider]?.keyEnv ?? "OPENAI_API_KEY"} is not set`
    : (problemOf(provider, config) ?? `it is none of ${providerNames(providers).join(", ")}`);
  return `the ${notes?.providerFile ? `provider "${provider}" of ${notes.providerFile}` : `saved provider "${provider}"`} is not used: ${why}`;
}

/**
 * What is wrong with one of the user's own providers; undefined when nothing is, or when there is none of this name. A worker
 * may have a good one of the name from its lead, whatever the file says.
 */
function problemOf(name: string, { providers, notes }: PureConfig): string | undefined {
  if (Object.hasOwn(providers ?? {}, name)) return undefined;
  return Object.hasOwn(notes?.badProviders ?? {}, name) ? notes!.badProviders![name] : undefined;
}

/**
 * What pure starts with: selectProvider with the settings below PURE_PROVIDER and PURE_MODEL, which they rank as. Throws when
 * the provider to use is one of the user's own that can't be used: the prompt would go to another one.
 */
export function startProvider(flags: { provider?: string; model?: string }, env: Env, config: PureConfig, anthropicCredentials: boolean): Selection {
  const { provider, model } = savedDefault(config, env);
  const saved = { PURE_PROVIDER: provider, PURE_MODEL: model && (provider ? `${provider}/${model}` : model) };
  /** The provider that a model's prefix names, also one that can't be used. */
  const prefix = (m: string | undefined) =>
    splitModel(m, config.providers).provider ?? (m?.includes("/") && problemOf(m.split("/")[0]!, config) ? m.split("/")[0] : undefined);
  const chosen = env.PURE_PROVIDER || provider || prefix(env.PURE_MODEL || saved.PURE_MODEL);
  const name = flags.provider ?? prefix(flags.model) ?? chosen;
  const problem = name && problemOf(name, config);
  if (problem) throw new Error(`the provider "${name}" in config.json can't be used: ${problem}`);
  // With --provider, a model for one that can't be used is not for the other.
  const lost = !!chosen && !!problemOf(chosen, config);
  const sel = selectProvider(
    flags,
    { ...env, PURE_PROVIDER: env.PURE_PROVIDER || saved.PURE_PROVIDER, PURE_MODEL: lost ? undefined : env.PURE_MODEL || saved.PURE_MODEL },
    anthropicCredentials,
    config.providers,
  );
  if (sel.why === "PURE_PROVIDER" && !env.PURE_PROVIDER) return { ...sel, why: "settings", setting: "provider" };
  if (sel.why.startsWith("PURE_MODEL") && !env.PURE_MODEL) return { ...sel, why: "the saved model", setting: "model" };
  return sel;
}

/** A provider's model when none is given: the built-in default, or the one its settings name. */
export const defaultModel = (name: ProviderName, providers?: CustomProviders): string | undefined =>
  isBuiltin(name) ? DEFAULT_MODELS[name] : providers?.[name]?.model;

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
export const tokens = (n: number): string =>
  n >= 1 << 20 && n % (1 << 20) === 0 ? `${n / (1 << 20)}M` : n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : `${Math.round(n / 1024)}k`;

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
