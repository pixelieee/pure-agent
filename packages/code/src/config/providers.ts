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
import { SAVED, sameVariable } from "./credentials.js";
import { isAnthropic } from "./endpoint.js";
import type { ConfigNotes, PureConfig } from "./settings.js";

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
  /** Said to the user: a project's file decided, or named a provider that can't be used and so does not count. */
  project?: { used: boolean; says: string };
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

/** Who named a provider: a flag, a variable, the user's settings, or the settings file of a project. */
type Chooser = "flag" | "environment" | "settings" | "project";

/** The provider that was chosen can't be used. Nothing else is used in its place: the prompt would go where nobody sent it. */
export class ChosenProviderError extends Error {
  constructor(
    /** What names it, for the user: `the saved provider "corp"`. */
    readonly what: string,
    readonly why: string,
    readonly by: Chooser,
    /** What was chosen, when only a key or an address is missing. */
    readonly wanted?: Selection,
  ) {
    super(`${what} can't be used: ${why}`);
  }
}

/**
 * What is wrong with one of the user's own providers; undefined when nothing is, or when there is none of this name. A worker
 * may have a good one of the name from its lead, whatever the file says.
 */
function problemOf(name: string, { providers, notes }: Pick<PureConfig, "providers" | "notes">): string | undefined {
  if (Object.hasOwn(providers ?? {}, name)) return undefined;
  return Object.hasOwn(notes?.badProviders ?? {}, name) ? notes!.badProviders![name] : undefined;
}

/** What a provider needs to be used: the environment, the user's own providers, and whether Anthropic has credentials. */
export interface Usable {
  env: Env;
  providers?: CustomProviders;
  notes?: ConfigNotes;
  /** False when there are none; left out, they are not looked at. */
  anthropic?: boolean;
}

/**
 * Why a provider can't be used, for the user, and what it lacks: a good `entry` in the settings, its `key` or its `address`.
 * Undefined when it can. The start, a setup, a removal, a check and an agent's own model all go by this. Connects to nothing.
 */
export function unusable(
  name: string,
  { env, providers, notes, anthropic }: Usable,
): { lacks: "entry" | "key" | "address"; why: string } | undefined {
  const bad = problemOf(name, { providers, notes });
  if (bad) return { lacks: "entry", why: bad };
  if (!isProvider(name, providers)) return { lacks: "entry", why: `it is none of ${providerNames(providers).join(", ")}` };
  if (name === "anthropic") return anthropic === false ? { lacks: "key", why: "there are no credentials for it" } : undefined;
  // Its key is optional: a server of one's own may take none.
  if (name === "openai-compatible") return env.OPENAI_BASE_URL ? undefined : { lacks: "address", why: "OPENAI_BASE_URL is not set" };
  const keyEnv = providers?.[name]?.keyEnv;
  if (hasKey(name, env, providers)) return undefined;
  if (keyEnv && !SAVED.test(keyEnv) && notes?.unreadKeys?.some((k) => sameVariable(k, keyEnv)))
    return {
      lacks: "key",
      why: `${keyEnv} is not set (it is in credentials.json, but only names like RELAY_API_KEY, in capitals, are read at start; set the provider up again and save its key, in the full-screen interface with /provider)`,
    };
  return { lacks: "key", why: `${keyEnv ?? "OPENAI_API_KEY"} is not set` };
}

/** The provider that a model's prefix names, also one of the user's own that can't be used. */
function prefixOf(model: string | undefined, config: PureConfig): string | undefined {
  const head = model?.includes("/") ? model.split("/")[0]! : "";
  return splitModel(model, config.providers).provider ?? (problemOf(head, config) ? head : undefined);
}

interface Flags {
  provider?: string;
  model?: string;
}

/** The provider that was chosen, by the first that names one, and how to call that; undefined when nothing does. */
function chosenOf(flags: Flags, env: Env, config: PureConfig): { name: string; what: string; by: Chooser } | undefined {
  const { provider, model, notes } = config;
  const theirs = notes?.project;
  if (flags.provider) return { name: flags.provider, what: `--provider ${flags.provider}`, by: "flag" };
  const flag = prefixOf(flags.model, config);
  if (flag) return { name: flag, what: `-m ${flags.model}`, by: "flag" };
  if (env.PURE_PROVIDER) return { name: env.PURE_PROVIDER, what: `PURE_PROVIDER ${env.PURE_PROVIDER}`, by: "environment" };
  if (provider)
    return theirs?.provider
      ? { name: provider, what: `the provider "${provider}" of ${theirs.file}`, by: "project" }
      : { name: provider, what: `the saved provider "${provider}"`, by: "settings" };
  const variable = prefixOf(env.PURE_MODEL || undefined, config);
  if (variable) return { name: variable, what: `PURE_MODEL ${env.PURE_MODEL}`, by: "environment" };
  // Also when a flag or a variable names another model, without a provider.
  const saved = prefixOf(model, config);
  return saved ? { name: saved, ...savedModel(config) } : undefined;
}

/** Whether the flags name a provider that can still be used: after a removal it may be gone. */
export function flagged(flags: Flags, env: Env, config: PureConfig): boolean {
  const chosen = chosenOf(flags, env, config);
  return chosen?.by === "flag" && !unusable(chosen.name, { env, ...config });
}

/** How to call the model of the settings, and whose it is. */
const savedModel = ({ model, notes }: PureConfig): { what: string; by: Chooser } =>
  notes?.project?.model
    ? { what: `the model "${model}" of ${notes.project.file}`, by: "project" }
    : { what: `the saved model "${model}"`, by: "settings" };

/** Whether requests go to Anthropic's or OpenAI's own API, whose model ids have no slash. */
const isOfficial = (name: ProviderName, env: Env): boolean => (name === "anthropic" ? isAnthropic(env) : name === "openai" && !env.OPENAI_BASE_URL);

/**
 * Why a model without a provider's name before it can't go to `provider`: it names one with a mistake in its entry, or
 * something that is no provider, while an official API knows no such id. Undefined when it can.
 */
export function strayPrefix(model: string, provider: ProviderName, { env, providers, notes }: Usable): string | undefined {
  const head = model.split("/")[0]!;
  if (head === model || !head) return undefined;
  const bad = problemOf(head, { providers, notes });
  if (bad) return `the provider "${head}" in config.json can't be used: ${bad}`;
  return isOfficial(provider, env) ? noProviderNamed(head, providers) : undefined;
}

const noProviderNamed = (head: string, providers?: CustomProviders) =>
  `"${head}" is no provider that is set up (${providerNames(providers).join(", ")})`;

/** startProvider() with the settings as they are. */
function select(flags: Flags, env: Env, config: PureConfig, anthropicCredentials: boolean): Selection {
  const { provider, providers, notes } = config;
  const chosen = chosenOf(flags, env, config);
  // A project's file does not stand in for what the user's says and nobody can read.
  if (notes?.unread && chosen?.by !== "flag" && chosen?.by !== "environment")
    throw new ChosenProviderError(notes.unread.what, notes.unread.why, "settings");
  // Anthropic without credentials is what is left when there is nothing. For the user's own choice that is said later; a project's is no choice.
  const gap = chosen && unusable(chosen.name, { env, providers, notes, anthropic: chosen.by === "project" ? anthropicCredentials : undefined });
  if (chosen && gap?.lacks === "entry") {
    const { name, what, by } = chosen;
    const mistake = problemOf(name, config) && by !== "project";
    // selectProvider says of --provider what it can be.
    if (mistake || !flags.provider) throw new ChosenProviderError(mistake ? `the provider "${name}" in config.json` : what, gap.why, by);
  }
  const model = config.model && (provider ? `${provider}/${config.model}` : config.model);
  // The saved model's prefix names one too, also when PURE_MODEL has another model.
  const named = provider ?? (env.PURE_MODEL && chosen?.by !== "environment" ? splitModel(model, providers).provider : undefined);
  const known = isProvider(named, providers) ? named : undefined;
  // With a flag or a variable for another provider, the model of one that is not there is not for the other.
  const lost = provider ? !known && !env.PURE_MODEL : !env.PURE_PROVIDER && !!problemOf((env.PURE_MODEL || model || "").split("/")[0]!, config);
  const sel = selectProvider(
    flags,
    { ...env, PURE_PROVIDER: env.PURE_PROVIDER || known, PURE_MODEL: lost ? undefined : env.PURE_MODEL || model },
    anthropicCredentials,
    providers,
  );
  if (chosen && gap) throw new ChosenProviderError(chosen.what, gap.why, chosen.by, sel);
  // Each model with a name before it that is no provider's; with a provider chosen, only the one that is used.
  const given: [model: string | undefined, { what: string; by: Chooser }][] = [
    [flags.model, { what: `-m ${flags.model}`, by: "flag" }],
    [env.PURE_MODEL, { what: `PURE_MODEL ${env.PURE_MODEL}`, by: "environment" }],
    [config.model, savedModel(config)],
  ];
  for (const [id, { what, by }] of chosen ? given.filter(([id]) => id).slice(0, 1) : given)
    if (id && id.indexOf("/") > 0 && (!chosen || sel.model === id) && isOfficial(sel.provider, env))
      throw new ChosenProviderError(what, noProviderNamed(id.split("/")[0]!, providers), by);
  if (!sel.model && chosen?.by === "project") throw new ChosenProviderError(chosen.what, "it needs a model", "project");
  if (sel.why === "PURE_PROVIDER" && !env.PURE_PROVIDER)
    return provider ? { ...sel, why: "settings", setting: "provider" } : { ...sel, why: "the saved model", setting: "model" };
  if (sel.why.startsWith("PURE_MODEL") && !env.PURE_MODEL) return { ...sel, why: "the saved model", setting: "model" };
  return sel;
}

/** What `f` gives; undefined when it throws. */
function orNone<T>(f: () => T): T | undefined {
  try {
    return f();
  } catch {
    return undefined;
  }
}

/**
 * What pure starts with: selectProvider with the settings below PURE_PROVIDER and PURE_MODEL, which they rank as. Throws a
 * ChosenProviderError when the provider that was chosen can't be used; a key of the environment decides only when none
 * was. What a project's file names is not the user's choice: when it can't be used, that file does not count.
 */
export function startProvider(flags: Flags, env: Env, config: PureConfig, anthropicCredentials: boolean): Selection {
  const { project, ...notes } = config.notes ?? {};
  if (!project) return select(flags, env, config, anthropicCredentials);
  const user = { ...config, ...project.user, notes };
  const own = () => select(flags, env, user, anthropicCredentials);
  try {
    const sel = select(flags, env, config, anthropicCredentials);
    const yours = chosenOf({}, {}, user)?.name;
    if (chosenOf(flags, env, config)?.by !== "project" || (yours ?? orNone(own)?.provider) === sel.provider) return sel;
    const says = yours ? `comes before yours, "${yours}"` : "is used; you have saved none";
    return { ...sel, project: { used: true, says: `${project.file}: its provider "${sel.provider}" ${says}` } };
  } catch (err) {
    if (!(err instanceof ChosenProviderError) || err.by !== "project") throw err;
    return { ...own(), project: { used: false, says: `${err.what} is not used: ${err.why}` } };
  }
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
