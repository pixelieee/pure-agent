// What the answers of /provider and the first-run setup change: the session's providers, the environment's keys and endpoints, and, when the user
// chose to save, the credentials and settings files. Returns what it did, as lines that never show a key or a URL.
import type { CustomProvider, CustomProviders, Env } from "@pure-agent/ai";
import { tilde } from "../../commands/shared.js";
import { credentialsFile, KEY_VARS, saveCredentials, type SetupProvider } from "../../config/credentials.js";
import { readConfig, saveUserConfig, userConfigFile } from "../../config/settings.js";
import type { ProviderSetup } from "./provider-form.js";

/** What a provider is set up in. All but `home` are the session's own, and changed in place. */
export interface ProviderContext {
  /** pure's home folder. */
  home: string;
  env: Env;
  providers: CustomProviders;
  /** The variables typed in this session: "Save it" later saves them too. The environment's own keys are never copied to disk. */
  typed: Set<string>;
}

/** Take an official API's key from the first-run setup, for this session or saved. */
export function configureKey(provider: SetupProvider, key: string, save: boolean, ctx: Omit<ProviderContext, "providers">): string[] {
  const { home, env, typed } = ctx;
  const variable = KEY_VARS[provider];
  // Saved first: when that fails, nothing has changed.
  const file = save && saveCredentials(home, { [variable]: key });
  env[variable] = key;
  typed.add(variable);
  if (!file) return [`${variable} is set for this session only; nothing was written to disk`];
  const how = process.platform === "win32" ? " (in your user profile)" : " with permissions 0600, so only you can read it";
  return [`saved ${variable} to ${tilde(file)}${how}`];
}

const BUILTIN_KEY_ENVS = new Set<string>(Object.values(KEY_VARS));

/** Environment variable name for a custom provider's key, never colliding (even case-insensitively) with built-in or already-used key variables. */
export function providerKeyEnv(name: string, used: Iterable<string> = []): string {
  const taken = new Set([...BUILTIN_KEY_ENVS, ...Array.from(used, (k) => k.toUpperCase())]);
  const stem = name.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const trimmed = stem.replace(/_API$/, "");
  const format = (base: string) => `${/^[A-Z]/.test(base) ? base : `PROVIDER_${base}`}_API_KEY`;
  const first = trimmed ? format(trimmed) : format(stem);
  if (!taken.has(first)) return first;
  const full = format(stem);
  if (!taken.has(full)) return full;
  const numberedBase = /^[A-Z]/.test(stem) ? stem : `PROVIDER_${stem}`;
  for (let n = 2; ; n++) {
    const candidate = `${numberedBase}_${n}_API_KEY`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Apply a completed /provider form. Saving a provider also saves what was typed for it earlier for this session only. */
export function configureProvider(r: ProviderSetup, { home, env, providers, typed }: ProviderContext): string[] {
  const vars: Record<string, string> = {};
  let spec: CustomProvider | undefined;
  /** The variables that are this provider's alone. */
  let own: string[] = [];
  // Read for a session-only edit too: a key typed now must not land in a variable that a saved provider uses.
  const savedProviders = !r.builtin ? readConfig(userConfigFile(home)).providers : undefined;
  if (r.builtin) {
    if (r.baseURL) vars.OPENAI_BASE_URL = r.baseURL;
    if (r.key) vars.OPENAI_API_KEY = r.key;
    own = ["OPENAI_BASE_URL", KEY_VARS.openai];
  } else {
    // Adding a new endpoint by API format starts fresh so an older provider's keyEnv never leaks to the new host.
    const was = r.api ? undefined : providers[r.name];
    const used = [...Object.entries(providers), ...Object.entries(savedProviders ?? {})]
      .filter(([k]) => r.api || k !== r.name)
      .map(([, p]) => p.keyEnv)
      .filter((k): k is string => !!k);
    // A saved provider may deliberately share a variable. Replacing its key must leave the other users alone.
    const current = was?.keyEnv?.toUpperCase();
    const shared = current && (BUILTIN_KEY_ENVS.has(current) || used.some((k) => k.toUpperCase() === current));
    const keyEnv = r.key && (!current || shared) ? providerKeyEnv(r.name, [...used, ...Object.keys(env)]) : was?.keyEnv;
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
  if (r.save) for (const name of own) if (typed.has(name) && env[name]) vars[name] ??= env[name];
  const changed = Object.keys(vars);
  // Saved first: when that fails, nothing has changed.
  if (r.save) {
    if (changed.length) saveCredentials(home, vars);
    if (spec) saveUserConfig(home, { providers: { ...savedProviders, [r.name]: spec } });
  }
  if (spec) providers[r.name] = spec;
  Object.assign(env, vars);
  for (const name of changed) typed.add(name);
  const lines: string[] = [];
  const endpoint = spec || changed.includes("OPENAI_BASE_URL");
  const key = changed.some((name) => name !== "OPENAI_BASE_URL");
  const what = [endpoint ? "endpoint" : "", key ? "key" : ""].filter(Boolean).join(" and ") || "settings";
  if (r.save) {
    lines.push(`${r.name}: ${what} saved`);
    if (changed.length) lines.push(`${changed.join(", ")} in ${tilde(credentialsFile(home))}`);
    if (spec) lines.push(`the provider in ${tilde(userConfigFile(home))}`);
  } else lines.push(`${r.name}: ${what} set for this session only; nothing was written to disk`);
  return lines;
}
