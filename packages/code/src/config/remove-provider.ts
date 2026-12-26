// Forgetting a provider, the opposite of configure-provider.ts: its key, and for a provider of the user's own its entry in
// the settings, on disk and in this process. What the environment sets is not pure's to change: it stays, and is reported.
import { isBuiltin, type CustomProviders } from "@pure-agent/ai";
import type { ProviderContext } from "./configure-provider.js";
import { credentialsToChange, KEY_VARS, saveCredentials, type SetupProvider } from "./credentials.js";
import { isObject, readConfig, saveUserConfig, userConfigFile } from "./settings.js";

/** A variable of the provider that is still set, and why: the environment sets it, or another provider uses it. */
export interface Kept {
  name: string;
  reason: "environment" | "shared";
}

const same = (a: string | undefined, b: string) => a?.toUpperCase() === b.toUpperCase();

/** Forget the provider `name`. Throws, and changes nothing, when a file can't be changed or others need the key of a built-in one. */
export function removeProvider(name: string, { home, shell, env, providers, typed }: ProviderContext): Kept[] {
  const file = userConfigFile(home);
  const config = readConfig(file);
  // Those in the file include what another pure has added since this one started.
  const all: CustomProviders = { ...config.providers, ...providers };
  const usersOf = (variable: string) => Object.keys(all).filter((other) => other !== name && same(all[other]!.keyEnv, variable));

  const kept: Kept[] = [];
  let vars: string[];
  if (isBuiltin(name)) {
    const key = KEY_VARS[name as SetupProvider];
    const users = usersOf(key);
    if (users.length) throw new Error(`the key of ${name} is also that of ${users.join(", ")}: remove ${users.length > 1 ? "them" : "it"} first`);
    vars = [key, key.replace(/API_KEY$/, "BASE_URL")];
  } else {
    const key = all[name]?.keyEnv;
    const shared = key && (Object.values(KEY_VARS).some((variable) => same(key, variable)) || usersOf(key).length > 0);
    if (shared && env[key]) kept.push({ name: key, reason: "shared" });
    vars = key && !shared ? [key] : [];
  }

  const before = credentialsToChange(home);
  const saved = vars.filter((variable) => before[variable] !== undefined);
  if (saved.length) saveCredentials(home, Object.fromEntries(saved.map((variable) => [variable, undefined])));
  const isDefault = config.provider === name;
  if (isDefault || (config.providers && Object.hasOwn(config.providers, name)))
    try {
      saveUserConfig(home, (was) => {
        const { [name]: _, ...rest } = isObject(was.providers) ? (was.providers as CustomProviders) : {};
        return {
          providers: Object.keys(rest).length ? rest : undefined,
          ...(isDefault ? { provider: undefined, model: undefined } : {}),
        };
      });
    } catch (err) {
      // The provider is still in the settings, so it keeps its key.
      if (saved.length) saveCredentials(home, Object.fromEntries(saved.map((variable) => [variable, before[variable] as string])));
      throw err;
    }

  delete providers[name];
  typed.delete(`providers.${name}`);
  for (const variable of vars) {
    typed.delete(variable);
    const given = shell[process.platform === "win32" ? variable.toUpperCase() : variable];
    if (given) {
      env[variable] = given;
      kept.push({ name: variable, reason: "environment" });
    } else delete env[variable];
  }
  return kept;
}
