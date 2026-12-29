// What /provider, the first-run setup and --rpc's `setup` change: the session's providers, the environment's keys and endpoints, and, when the user
// chose to save, the credentials and settings files. Says what it did in lines that never show a key or a URL.
import { PROVIDERS, type CustomProvider, type CustomProviders, type Env } from "@pure-agent/ai";
import {
  BUILTIN_VARS,
  credentialsFile,
  credentialsToChange,
  forgetLegacyAlias,
  KEY_VARS,
  legacyAliasSource,
  loadCredentials,
  readCredentials,
  SAVED_KEY,
  sameVariable,
  saveCredentials,
  type SetupProvider,
  urlOf,
} from "./credentials.js";
import { jsonToChange } from "../common/change-file.js";
import { tilde } from "./paths.js";
import { isObject, readConfig, saveUserConfig, userConfigFile } from "./settings.js";

/** What a new provider may be called. */
export const PROVIDER_NAME = /^[A-Za-z][\w-]*$/;
/** What a base URL looks like. */
export const BASE_URL = /^https?:\/\/\S+$/;

/** Why a new provider can't be called `name`; undefined when it can. Names that differ only in case count as the same. */
export function nameTaken(name: string, existing: string[]): string | undefined {
  const same = (other: string) => other.toLowerCase() === name.toLowerCase();
  if (PROVIDERS.some(same)) return "that name is taken by a built-in provider";
  const has = existing.find(same);
  return has && `"${has}" exists: pick it in the list to change it, or use another name`;
}

/** A provider to add or to change. */
export interface ProviderSetup {
  name: string;
  builtin: boolean;
  /** For a new provider: the format picked. */
  api?: CustomProvider["api"];
  /** Left out: keep the current one. "", for openai: its official API. */
  baseURL?: string;
  /** Left out: keep the current one (or none). */
  key?: string;
  /** For a new provider: its default model. */
  model?: string;
  /** Write the key (and a built-in's URL) to the credentials file, and a new provider to the settings. */
  save: boolean;
}

/** What a provider is set up in. All but `home` and `shell` are the session's own, and changed in place. */
export interface ProviderContext {
  /** pure's home folder. */
  home: string;
  /** What the shell set, which the next start gets again (see shellEnv). */
  shell: Env;
  env: Env;
  providers: CustomProviders;
  /**
   * The variables typed in this session: "Save it" later saves them too. The environment's own keys are never copied to
   * disk. And `providers.<name>` for each provider of the user's own that was added or changed.
   */
  typed: Set<string>;
}

/**
 * What to save for a built-in provider: its key and the endpoint in use with it, as the pair loadCredentials reads (no
 * endpoint: an old saved one is removed, or the key would go there next time). Undefined when the key was not typed
 * and is not in the file: it is the environment's, and is not copied to disk unasked.
 */
function pair(provider: SetupProvider, typed: Env, { home, env }: Pick<ProviderContext, "home" | "env">): Env | undefined {
  const key = KEY_VARS[provider];
  const url = key.replace(/API_KEY$/, "BASE_URL");
  if (!typed[key] && (!env[key] || env[key] !== credentialsToChange(home)[key])) return undefined;
  return { [key]: typed[key] ?? env[key], [url]: (typed[url] ?? env[url]) || undefined };
}

/** Take an official API's key from the first-run setup, for this session or saved. */
export function configureKey(provider: SetupProvider, key: string, save: boolean, ctx: Omit<ProviderContext, "providers">): string[] {
  const { home, env, typed } = ctx;
  const variable = KEY_VARS[provider];
  const kept = pair(provider, { [variable]: key }, ctx)!;
  // Saved first: when that fails, nothing has changed.
  const file = save && saveCredentials(home, kept);
  env[variable] = key;
  typed.add(variable);
  if (!file) return [`${variable} is set for this session only; nothing was written to disk`];
  const how = process.platform === "win32" ? " (in your user profile)" : " with permissions 0600, so only you can read it";
  const names = Object.keys(kept).filter((name) => kept[name]);
  return [`saved ${names.join(" and ")} to ${tilde(file)}${how}`];
}

const BUILTIN_KEY_ENVS = new Set<string>(Object.values(KEY_VARS));

/**
 * The saved variables that a new key of the provider `name` in `now` takes the place of: those in `was`, each with the
 * address saved beside it, unless another provider uses it, also one in the settings file that this pure can't use.
 */
function replaced(home: string, name: string, now: string, was: (string | undefined)[], used: string[]): string[] {
  const left = was.filter((key): key is string => !!key && !sameVariable(key, now));
  if (!left.length) return [];
  const { providers } = jsonToChange(userConfigFile(home));
  const inFile = Object.entries(isObject(providers) ? providers : {}).flatMap(([k, p]) =>
    k !== name && isObject(p) && typeof p.keyEnv === "string" ? [p.keyEnv] : [],
  );
  const others = [...BUILTIN_VARS, ...used, ...inFile];
  const gone = left.filter((key) => !others.some((other) => other.toUpperCase() === key.toUpperCase())).flatMap((key) => [key, urlOf(key)]);
  return Object.keys(credentialsToChange(home)).filter((variable) => gone.some((key) => sameVariable(key, variable)));
}

/** The names for the variable of a provider's key, in the order they are tried: `numbered` from 2 up. */
function keyEnvNames(name: string): { first: string; full: string; numbered: (n: number | string) => string } {
  const stem = name.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const base = (s: string) => (/^[A-Z]/.test(s) ? s : `PROVIDER_${s}`);
  const trimmed = stem.replace(/_API$/, "") || stem;
  return { first: `${base(trimmed)}_API_KEY`, full: `${base(stem)}_API_KEY`, numbered: (n) => `${base(stem)}_${n}_API_KEY` };
}

/** Environment variable name for a custom provider's key, never colliding (even case-insensitively) with built-in or already-used key variables. */
export function providerKeyEnv(name: string, used: Iterable<string> = []): string {
  const taken = new Set([...BUILTIN_KEY_ENVS, ...Array.from(used, (k) => k.toUpperCase())]);
  const { first, full, numbered } = keyEnvNames(name);
  if (!taken.has(first)) return first;
  if (!taken.has(full)) return full;
  for (let n = 2; ; n++) if (!taken.has(numbered(n))) return numbered(n);
}

/** Whether providerKeyEnv() gives a provider this variable, when others are taken. */
export function mayBeKeyEnvOf(name: string, variable: string): boolean {
  const { first, full, numbered } = keyEnvNames(name);
  return [first, full, numbered(/_(\d+)_API_KEY$/.exec(variable)?.[1] ?? 2)].includes(variable);
}

function readSavedCredentials(home: string, failClosed: boolean): Record<string, unknown> {
  if (failClosed) return credentialsToChange(home);
  try {
    return readCredentials(home);
  } catch {
    return {};
  }
}

function hasEnvVar(vars: Record<string, unknown>, target: string): boolean {
  const upper = target.toUpperCase();
  return Object.entries(vars).some(([name, value]) => Boolean(value) && name.toUpperCase() === upper);
}

function baseUrlKeyVars(...sources: Record<string, unknown>[]): string[] {
  const keys: string[] = [];
  for (const source of sources) {
    for (const [name, value] of Object.entries(source)) {
      if (value && /^.+_BASE_URL$/i.test(name)) keys.push(name.replace(/_BASE_URL$/i, "_API_KEY"));
    }
  }
  return keys;
}

/**
 * Apply a completed /provider form. Throws, and changes nothing, when a new provider's name is taken. Saving a provider
 * also saves what was typed for it earlier for this session only.
 * `saved` is false when it is set for this session only, also when that is because its key is the environment's.
 */
export function configureProvider(r: ProviderSetup, { home, shell, env, providers, typed }: ProviderContext): { lines: string[]; saved: boolean } {
  const vars: Record<string, string> = {};
  let spec: CustomProvider | undefined;
  let was: CustomProvider | undefined;
  /** The variables that are this provider's alone. */
  let own: string[] = [];
  /** The variables of another provider's key. */
  let used: string[] = [];
  let legacySource: string | undefined;
  let shared = false;
  // Read for a session-only edit too: a key typed now must not land in a variable that a saved provider uses.
  const savedProviders = !r.builtin ? readConfig(userConfigFile(home)).providers : undefined;
  if (r.builtin) {
    if (r.baseURL !== undefined) vars.OPENAI_BASE_URL = r.baseURL;
    if (r.key) vars.OPENAI_API_KEY = r.key;
    own = ["OPENAI_BASE_URL", KEY_VARS.openai];
  } else {
    // The saved ones include those another pure has added since this one started.
    const taken = r.api && nameTaken(r.name, Object.keys({ ...savedProviders, ...providers }));
    if (taken) throw new Error(`cannot add ${r.name}: ${taken}`);
    was = r.api ? undefined : providers[r.name];
    used = [...Object.entries(providers), ...Object.entries(savedProviders ?? {})]
      .filter(([k]) => k !== r.name)
      .map(([, p]) => p.keyEnv)
      .filter((k): k is string => !!k);
    // A saved provider may deliberately share a variable. Replacing its key must leave the other users alone.
    const current = was?.keyEnv?.toUpperCase();
    shared = !!current && (BUILTIN_VARS.includes(current) || used.some((k) => k.toUpperCase() === current));
    legacySource = legacyAliasSource(env, was?.keyEnv);
    const savedCredentials = r.key ? readSavedCredentials(home, r.save) : {};
    const pairedUrl = current?.endsWith("_API_KEY") ? current.replace(/_API_KEY$/, "_BASE_URL") : undefined;
    const paired = pairedUrl ? [savedCredentials, env, shell].some((source) => hasEnvVar(source, pairedUrl)) : false;
    // Nor can a typed key stay in a variable that the credentials file can't set as a key (RELAY_KEY, *_BASE_URL),
    // a temporary legacy alias, or one that the shell sets or pairs with a *_BASE_URL.
    const move = !was?.keyEnv || !!legacySource || shared || !SAVED_KEY.test(was.keyEnv) || hasEnvVar(shell, was.keyEnv) || paired;
    let keyEnv = was?.keyEnv;
    if (r.key && move) {
      const avoid = [
        ...used,
        ...Object.keys(env),
        ...Object.keys(shell),
        ...Object.keys(savedCredentials),
        ...baseUrlKeyVars(savedCredentials, env, shell),
      ];
      keyEnv = providerKeyEnv(r.name, avoid);
    }
    spec = {
      api: r.api ?? was?.api ?? "chat",
      baseURL: r.baseURL ?? was?.baseURL ?? "",
      ...(keyEnv ? { keyEnv } : {}),
      ...((r.model ?? was?.model) ? { model: r.model ?? was?.model } : {}),
    };
    if (r.key && keyEnv) vars[keyEnv] = r.key;
    // A shared variable may hold a key typed for another provider for this session only: that one stays off disk.
    if (keyEnv && !shared) own = [keyEnv];
  }
  // An address, a key or a format given in this process is ours to save. Else only the model is: another pure may have
  // changed the rest since this one started, and its key must not go to the address from before.
  const mark = `providers.${r.name}`;
  const edited = Boolean(r.api || r.baseURL || r.key);
  const theirs = savedProviders?.[r.name];
  const onlyModel = !!spec && !!theirs && !edited && !typed.has(mark);
  const withModel = <T extends object>(entry: T) => ({ ...entry, ...(spec?.model ? { model: spec.model } : {}) });
  // Keep the resolved alias's source keyEnv on non-key saves; never serialize a runtime alias to config.json.
  const diskSpec = spec && legacySource && !r.key ? { ...spec, keyEnv: legacySource } : spec;
  const toSave = onlyModel ? withModel(theirs) : diskSpec;
  if (r.save) for (const name of own) if (typed.has(name) && env[name]) vars[name] ??= env[name];
  const changed = Object.keys(vars);
  // A new key in another variable replaces the saved one all the same. Without a new key, that one is still needed.
  const now = toSave?.keyEnv;
  const old = r.save && now && vars[now] ? replaced(home, r.name, now, [was?.keyEnv, legacySource, theirs?.keyEnv], used) : [];
  const gone = Object.fromEntries(old.map((variable) => [variable, undefined]));
  const kept: Env | undefined = !r.save ? {} : r.builtin ? (changed.length ? pair("openai", vars, { home, env }) : {}) : { ...vars, ...gone };
  // Saved first: when that fails, nothing has changed.
  if (r.save) {
    const names = Object.keys(kept ?? {});
    const before = names.length ? credentialsToChange(home) : {};
    if (kept && names.length) saveCredentials(home, kept);
    try {
      // Beside those in the file as it is then: also what another pure adds meanwhile, and what this one can't use.
      if (toSave)
        saveUserConfig(home, ({ providers: saved }) => {
          const all = isObject(saved) ? (saved as CustomProviders) : {};
          const entry = all[r.name];
          if (legacySource && !r.key && (!isObject(entry) || entry.keyEnv !== legacySource))
            throw new Error(
              `${r.name} was changed or removed in ${tilde(userConfigFile(home))} since this session started; re-enter its settings and key to save`,
            );
          return { providers: { ...all, [r.name]: onlyModel && isObject(entry) ? withModel(entry) : toSave } };
        });
    } catch (err) {
      // The settings still have the old endpoint, which must not get the new key.
      if (names.length) saveCredentials(home, Object.fromEntries(names.map((name) => [name, before[name] as string | undefined])));
      throw err;
    }
  }
  if (edited) typed.add(mark);
  if (spec) providers[r.name] = spec;
  Object.assign(env, vars);
  if (legacySource && was?.keyEnv && spec?.keyEnv && !sameVariable(was.keyEnv, spec.keyEnv) && !shared) {
    delete env[was.keyEnv];
    forgetLegacyAlias(env, was.keyEnv);
  }
  for (const name of changed) typed.add(name);
  for (const name of old) {
    typed.delete(name);
    if (!hasEnvVar(shell, name)) delete env[name];
  }
  const lines: string[] = [];
  const endpoint = spec || changed.includes("OPENAI_BASE_URL");
  const key = changed.some((name) => name !== "OPENAI_BASE_URL");
  const what = [endpoint ? "endpoint" : "", key ? "key" : ""].filter(Boolean).join(" and ") || "settings";
  if (!kept)
    lines.push(
      `${r.name}: ${what} set for this session only: it is saved together with its key, and that comes from your environment`,
      `to save both, type the key in /provider too; or set OPENAI_BASE_URL next to OPENAI_API_KEY`,
    );
  else if (r.save) {
    lines.push(`${r.name}: ${what} saved`);
    const names = Object.keys(kept).filter((name) => kept[name]);
    if (names.length) lines.push(`${names.join(", ")} in ${tilde(credentialsFile(home))}`);
    if (spec) lines.push(`the provider in ${tilde(userConfigFile(home))}`);
    // What was typed for a variable that the shell sets, or for another provider that shares it, does not last.
    const mine = r.builtin ? ["OPENAI_BASE_URL", KEY_VARS.openai] : spec?.keyEnv ? [spec.keyEnv] : [];
    const over = mine.filter((name) => typed.has(name) && shell[name] && shell[name] !== env[name]);
    const next = { ...shell };
    loadCredentials(home, next);
    if (over.length)
      lines.push(
        `${over.join(" and ")} ${over.length > 1 ? "are" : "is"} also set in your environment: the next start uses that, not what was typed`,
        `to change that, unset it there${spec ? `, or type a key for ${r.name}` : ""}`,
      );
    else if (spec?.keyEnv && typed.has(spec.keyEnv) && next[spec.keyEnv] !== env[spec.keyEnv])
      lines.push(
        `${spec.keyEnv} is shared, and its key was typed for this session only: the next start uses ${next[spec.keyEnv] ? "the one saved before" : "none"}`,
        `to change that, save the provider it was typed for, or type a key for ${r.name}`,
      );
  } else lines.push(`${r.name}: ${what} set for this session only; nothing was written to disk`);
  return { lines, saved: r.save && !!kept };
}
