// Forgetting a provider, the opposite of configure-provider.ts: its key, and for a provider of the user's own its entry in
// the settings, on disk and in this process. What the environment sets is not pure's to change: it stays, and is reported.
import { isBuiltin } from "@pure-agent/ai";
import { jsonToChange } from "../common/change-file.js";
import { mayBeKeyEnvOf, type ProviderContext } from "./configure-provider.js";
import { BUILTIN_VARS, credentialsToChange, KEY_VARS, sameVariable, saveCredentials, urlOf, type SetupProvider } from "./credentials.js";
import { isObject, saveUserConfig, userConfigFile, type PureConfig } from "./settings.js";

/**
 * A variable that is still set, and why: the environment sets it, another provider uses it, or it is saved under a name that
 * pure gives to keys of this provider, but no provider uses it. Something else may, such as an MCP server.
 */
export interface Kept {
  name: string;
  reason: "environment" | "shared" | "unused";
}

const same = (a: string, b: string) => a.toUpperCase() === b.toUpperCase();

/** The entries of a `providers` object, whatever is in it: one that pure can't use still says which key is its. */
function entriesOf(providers: unknown): Record<string, unknown> {
  if (providers === undefined) return {};
  if (!isObject(providers)) throw new Error("the providers in the settings file are not a JSON object: fix or remove them, then try again");
  return providers;
}

/** Forget the provider `name`. Throws, and changes nothing, when a file can't be changed or others need the key of a built-in one. */
export function removeProvider(name: string, { home, shell, env, providers, typed }: ProviderContext): Kept[] {
  const config = jsonToChange(userConfigFile(home));
  const inFile = entriesOf(config.providers);
  const before = credentialsToChange(home);
  // The file and this session can name different keys for one provider: another pure may have changed the file since this
  // one started, and a key typed for this session only can be in a variable of its own.
  const keysOf = (provider: string): string[] =>
    [inFile, providers].flatMap((all) => {
      const entry = Object.hasOwn(all, provider) ? all[provider] : undefined;
      return isObject(entry) && typeof entry.keyEnv === "string" ? [entry.keyEnv] : [];
    });
  const others = [...new Set([...Object.keys(inFile), ...Object.keys(providers)])].filter((other) => other !== name);
  const usersOf = (key: string) => others.filter((other) => keysOf(other).some((k) => same(k, key)));

  const kept: Kept[] = [];
  const vars: string[] = [];
  if (isBuiltin(name)) {
    const key = KEY_VARS[name as SetupProvider];
    const users = [...new Set([...usersOf(key), ...usersOf(urlOf(key))])];
    if (users.length) throw new Error(`the key of ${name} is also that of ${users.join(", ")}: remove ${users.length > 1 ? "them" : "it"} first`);
    vars.push(key, urlOf(key));
  } else {
    const isShared = (key: string) => BUILTIN_VARS.some((variable) => same(key, variable)) || usersOf(key).length > 0;
    const saved = Object.keys(before);
    const keys = keysOf(name);
    // An earlier pure may have left these when the key moved to another variable; only the user can tell.
    for (const variable of saved)
      if (mayBeKeyEnvOf(name, variable) && !isShared(variable) && !keys.some((key) => sameVariable(key, variable)))
        kept.push({ name: variable, reason: "unused" });
    for (const key of new Set(keys)) {
      if (!isShared(key)) {
        vars.push(key);
        // An address saved by hand beside the key: it is only ever used with that key, unless another provider has its key there.
        const url = urlOf(key);
        if (url !== key && saved.some((variable) => sameVariable(variable, url))) {
          if (isShared(url)) kept.push({ name: url, reason: "shared" });
          else vars.push(url);
        }
      } else if (env[key] || saved.some((variable) => sameVariable(variable, key))) kept.push({ name: key, reason: "shared" });
    }
  }

  const saved = Object.keys(before).filter((variable) => vars.some((v) => sameVariable(v, variable)));
  if (saved.length) saveCredentials(home, Object.fromEntries(saved.map((variable) => [variable, undefined])));
  if (config.provider === name || Object.hasOwn(inFile, name))
    try {
      saveUserConfig(home, (was) => {
        const { [name]: _, ...rest } = entriesOf(was.providers);
        return {
          providers: Object.keys(rest).length ? (rest as PureConfig["providers"]) : undefined,
          ...(was.provider === name ? { provider: undefined, model: undefined } : {}), // another may be chosen by now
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
