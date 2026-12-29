// API keys the first-run setup may save: ~/.pure/credentials.json, only when the user chose it. The environment
// always wins over a saved key.
import fs from "node:fs";
import path from "node:path";
import type { CustomProviders } from "@pure-agent/ai";
import { changeFile } from "../common/change-file.js";
import { readText } from "../common/read-text.js";
import { sweepTemporary } from "../common/replace-file.js";

export const KEY_VARS = { openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY" } as const;
export type SetupProvider = keyof typeof KEY_VARS;
type Vars = Record<string, string | undefined>;

/** What to do to set the variable on this platform, as lines for the transcript. */
export function envHelp(provider: SetupProvider, platform: string): string[] {
  const name = KEY_VARS[provider];
  const lines =
    platform === "win32"
      ? [`Set ${name} for your account, then open a new terminal:`, `  setx ${name} "<your key>"`]
      : [`Add this to your shell profile (~/.bashrc, ~/.zshrc), then open a new terminal:`, `  export ${name}="<your key>"`];
  return [...lines, "Then run pure again."];
}

/** Saved keys: ~/.pure/credentials.json, only when the user chose it in setup. */
export const credentialsFile = (home: string) => path.join(home, "credentials.json");

/** What the credentials file may set: the providers' keys, and *_API_KEY and *_BASE_URL variables (/provider). */
export const SAVED = /^[A-Z][A-Z0-9_]*_(API_KEY|BASE_URL)$/;

/** A saved key variable name (`*_API_KEY`), excluding `*_BASE_URL` endpoints. */
export const SAVED_KEY = /^[A-Z][A-Z0-9_]*_API_KEY$/;

/** Case-insensitive endpoint variable suffix excluded from legacy key aliasing. */
const ENDPOINT_VAR = /_BASE_URL$/i;

/** Prefix for in-memory aliases of legacy non-*_API_KEY credentials (never written to config.json). */
const LEGACY_PREFIX = "PURE_LEGACY_";

/** Provenance of runtime aliases created by resolveLegacyCredentials(), keyed by the env object: alias -> source keyEnv. */
const LEGACY_SOURCES = new WeakMap<Vars, Map<string, string>>();

/** Original `keyEnv` name behind a runtime alias created in `env`, or undefined if `name` is not one. */
export function legacyAliasSource(env: Vars, name: string | undefined): string | undefined {
  return name ? LEGACY_SOURCES.get(env)?.get(name) : undefined;
}

/** Forget a runtime alias's provenance in `env` once no provider uses it. */
export function forgetLegacyAlias(env: Vars, name: string): void {
  LEGACY_SOURCES.get(env)?.delete(name);
}

/** Env var carrying non-secret legacy alias -> source keyEnv variable-name mapping to swarm workers. */
const WORKER_LEGACY_KEYS = "PURE_WORKER_LEGACY_KEYS";

const ENV_NAME = /^[A-Za-z_]\w*$/;

/** Non-secret env entry carrying legacy alias provenance (variable names only) to a swarm worker; empty when none. */
export function workerLegacyEnv(env: Vars): Record<string, string> {
  const sources = LEGACY_SOURCES.get(env);
  if (!sources?.size) return {};
  const pairs = [...sources].filter(([alias]) => Boolean(env[alias]));
  return pairs.length ? { [WORKER_LEGACY_KEYS]: JSON.stringify(Object.fromEntries(pairs)) } : {};
}

/**
 * Consume the worker legacy-alias metadata env var from `env` (deleting it) and, when `restore` is true, record
 * validated alias -> source mappings (variable names only, never secret values) for aliases present in `env`.
 */
export function takeWorkerLegacyAliases(env: Vars, restore: boolean): void {
  const json = env[WORKER_LEGACY_KEYS];
  delete env[WORKER_LEGACY_KEYS];
  if (!restore || !json) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
  let sources = LEGACY_SOURCES.get(env);
  for (const [alias, source] of Object.entries(parsed)) {
    if (!SAVED_KEY.test(alias) || typeof source !== "string" || !ENV_NAME.test(source) || !env[alias]) continue;
    if (!sources) LEGACY_SOURCES.set(env, (sources = new Map()));
    sources.set(alias, source);
  }
}

/** Whether two names are one environment variable: on Windows case does not matter. */
export const sameVariable = (a: string, b: string): boolean => (process.platform === "win32" ? a.toUpperCase() === b.toUpperCase() : a === b);

/** The variable of the address that is saved with a key, and only ever used with it; the name as it is when it is no *_API_KEY. */
export const urlOf = (key: string): string => key.replace(/API_KEY$/i, "BASE_URL");

/** The variables of the built-in providers: their keys and their addresses. */
export const BUILTIN_VARS: readonly string[] = Object.values(KEY_VARS).flatMap((key) => [key, urlOf(key)]);

/** The text of the credentials file; undefined when there is none. */
function textOf(file: string): string | undefined {
  try {
    return readText(file);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ENOENT") return undefined;
    throw new Error(`cannot read ${file} (${code})`);
  }
}

/** What is in the text of the credentials file. The error names the file and never quotes it: JSON.parse's own message would show a piece of a key. */
function parse(file: string, text: string | undefined): Record<string, unknown> {
  if (text === undefined) return {};
  let saved: unknown;
  try {
    saved = JSON.parse(text);
  } catch {
    // Reported below, without the parser's message.
  }
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error(`${file} does not hold a JSON object`);
  return saved as Record<string, unknown>;
}

/** What the credentials file holds; empty when there is no file. Throws when it can't be read. */
export function readCredentials(home: string): Record<string, unknown> {
  const file = credentialsFile(home);
  return parse(file, textOf(file));
}

/**
 * Why a saved endpoint and its key (`<prefix>_BASE_URL` and `<prefix>_API_KEY`) can't be used with this environment;
 * undefined when they can. Only together: a key must never go to a URL it was not saved with. A key saved without a
 * URL has no pair, and is used like any other.
 */
function unpaired(prefix: string, saved: Record<string, unknown>, env: Vars): string | undefined {
  const [url, key, token] = [`${prefix}_BASE_URL`, `${prefix}_API_KEY`, `${prefix}_AUTH_TOKEN`];
  if (!saved[url]) return undefined;
  if (!saved[key]) return `the saved ${url} is not used: no ${key} is saved with it`;
  const other = [url, key, token].find((name) => env[name] && env[name] !== saved[name]);
  return other && `the saved ${url} and ${key} are not used: ${other} is set in the environment`;
}

/** The variables a built-in provider reads its endpoint from, and its key or token. */
const BUILTIN: [url: string, ...secrets: string[]][] = [
  ["OPENAI_BASE_URL", KEY_VARS.openai],
  ["ANTHROPIC_BASE_URL", KEY_VARS.anthropic, "ANTHROPIC_AUTH_TOKEN"],
];

/**
 * Why pure must not start: an endpoint is saved without a key, and the environment sets that provider's key without an
 * endpoint. An earlier version saved it so when the key came from the environment, and sent the key there. Now the key
 * would go to the default endpoint, and nobody can tell which of the two it is for. Undefined when there is no such key.
 * To ask before loadCredentials; not in a swarm worker, whose key is the one its lead uses.
 */
export function undecidedKey(home: string, env: Vars): string | undefined {
  let saved: Record<string, unknown>;
  try {
    saved = readCredentials(home);
  } catch {
    return undefined; // loadCredentials says so
  }
  const given = (v: unknown) => typeof v === "string" && v.trim() !== "";
  const file = credentialsFile(home);
  const lines: string[] = [];
  for (const [url, ...secrets] of BUILTIN) {
    const set = secrets.filter((name) => env[name]);
    if (!given(saved[url]) || given(saved[secrets[0]!]) || given(env[url]) || !set.length) continue;
    lines.push(
      `can't tell which endpoint ${set.join(" and ")} in your environment ${set.length > 1 ? "are" : "is"} for: ${url} is saved in ${file} without a key`,
      `  for that endpoint, set ${url} in your environment too, to the value in that file`,
      `  for anything else, such as the provider's own API, remove ${url} from that file`,
    );
  }
  return lines.length ? [...lines, "pure did not start, so no key was sent anywhere"].join("\n") : undefined;
}

/**
 * A copy of the environment as the shell set it, to take before loadCredentials adds the saved keys: the next start gets
 * these again. Names are in upper case on Windows, where case does not matter.
 */
export function shellEnv(env: Vars): Vars {
  return process.platform === "win32" ? Object.fromEntries(Object.entries(env).map(([name, v]) => [name.toUpperCase(), v])) : { ...env };
}

/** Remove the temporary files that a killed process left beside the credentials file, where a link leads: they have keys in them. */
function sweepLeft(home: string): void {
  let file = credentialsFile(home);
  try {
    file = fs.realpathSync.native(file);
  } catch {
    // None yet.
  }
  sweepTemporary(path.dirname(file), path.basename(file));
}

/**
 * Put saved keys (and endpoints) into `env` where it has none; the environment always wins. An endpoint and its key
 * are used together or not at all. `warn` hears why saved ones are not used.
 */
export function loadCredentials(home: string, env: Vars, warn: (msg: string) => void = () => {}): void {
  sweepLeft(home);
  let saved: Record<string, unknown>;
  try {
    saved = readCredentials(home);
  } catch (err) {
    return warn(`${(err as Error).message}; saved keys are not used`);
  }
  const apart = new Set<string>();
  for (const url of Object.keys(saved).filter((name) => SAVED.test(name) && name.endsWith("_BASE_URL"))) {
    const key = url.replace(/BASE_URL$/, "API_KEY");
    const why = unpaired(url.replace(/_BASE_URL$/, ""), saved, env);
    if (!why) continue;
    apart.add(url).add(key);
    if (!env[url] || !(env[key] || env[key.replace(/API_KEY$/, "AUTH_TOKEN")])) warn(why); // else the environment replaces both, as it should
  }
  for (const [name, v] of Object.entries(saved)) if (SAVED.test(name) && !apart.has(name) && typeof v === "string" && v && !env[name]) env[name] = v;
}

/** Whether `vars` holds a non-empty value for `name` (case-insensitive on Windows). */
function hasEnvValue(vars: Vars | undefined, name: string): boolean {
  if (!vars) return false;
  if (vars[name]) return true;
  if (process.platform === "win32") return Object.entries(vars).some(([k, v]) => !!v && k.toUpperCase() === name.toUpperCase());
  return false;
}

/**
 * Resolve user-declared custom providers whose `keyEnv` is a legacy non-`SAVED` identifier (such as `RELAY_KEY` from
 * v0.1.0) against `~/.pure/credentials.json` into collision-free `*_API_KEY` aliases in `env` and in a cloned
 * `providers` map. Respects shell precedence, `*_BASE_URL` exclusion, whitespace checks, and case-insensitive
 * ambiguity; never writes files or imports undeclared names.
 */
export function resolveLegacyCredentials(home: string, env: Vars, providers: CustomProviders | undefined, shell?: Vars): CustomProviders | undefined {
  if (!providers) return providers;
  const entries = Object.entries(providers);
  const candidates = entries.filter(
    ([, spec]) =>
      spec.keyEnv &&
      !SAVED.test(spec.keyEnv) &&
      !ENDPOINT_VAR.test(spec.keyEnv) &&
      !hasEnvValue(env, spec.keyEnv) &&
      !hasEnvValue(shell, spec.keyEnv),
  );
  if (!candidates.length) return providers;
  let saved: Record<string, unknown>;
  try {
    saved = readCredentials(home);
  } catch {
    return providers;
  }
  const taken = new Set<string>([
    ...BUILTIN_VARS.map((k) => k.toUpperCase()),
    ...Object.keys(env).map((k) => k.toUpperCase()),
    ...Object.keys(shell ?? {}).map((k) => k.toUpperCase()),
    ...Object.keys(saved).map((k) => k.toUpperCase()),
    ...entries.flatMap(([, spec]) => (spec.keyEnv ? [spec.keyEnv.toUpperCase()] : [])),
  ]);
  for (const source of [saved, env, shell ?? {}])
    for (const [k, v] of Object.entries(source)) if (v && ENDPOINT_VAR.test(k)) taken.add(k.replace(ENDPOINT_VAR, "_API_KEY").toUpperCase());

  const aliases = new Map<string, string>();
  let out: CustomProviders | undefined;
  for (const [name, spec] of candidates) {
    const raw = spec.keyEnv!;
    const matches = Object.keys(saved).filter((k) => k.toUpperCase() === raw.toUpperCase());
    if (matches.length !== 1 || matches[0] !== raw) continue;
    const value = saved[raw];
    if (typeof value !== "string" || !value.trim()) continue;
    let alias = aliases.get(raw);
    if (!alias) {
      const stem = raw.toUpperCase().replace(/[^A-Z0-9]/g, "_");
      const base = `${LEGACY_PREFIX}${stem}`;
      alias = `${base}_API_KEY`;
      for (let n = 2; taken.has(alias); n++) alias = `${base}_${n}_API_KEY`;
      taken.add(alias);
      aliases.set(raw, alias);
      env[alias] = value;
      let sources = LEGACY_SOURCES.get(env);
      if (!sources) LEGACY_SOURCES.set(env, (sources = new Map()));
      sources.set(alias, raw);
    }
    out ??= { ...providers };
    out[name] = { ...spec, keyEnv: alias };
  }
  return out ?? providers;
}

/** What the file holds, for a change of it. Throws as saveCredentials() does. */
export function credentialsToChange(home: string): Record<string, unknown> {
  try {
    return readCredentials(home);
  } catch (err) {
    throw new Error(`${(err as Error).message}; nothing was saved, so the keys in it are not lost: fix or move the file, then try again`);
  }
}

/**
 * Take the rights of other people from the file (POSIX). The owner's stay: one that is read-only for the user is not written.
 * Throws when that can't be done, such as for a file of another owner; `end` closes the message.
 */
function keepPrivate(file: string, end: string): void {
  const stats = process.platform === "win32" ? undefined : fs.statSync(file, { throwIfNoEntry: false });
  if (!stats?.isFile() || !(stats.mode & 0o077)) return;
  try {
    fs.chmodSync(file, stats.mode & 0o700);
  } catch (err) {
    const why = (err as NodeJS.ErrnoException).code ?? (err as Error).message;
    throw new Error(`other people can read ${file}, and pure can't change that (${why}): ${end}`);
  }
}

/**
 * Save keys (and endpoints) by variable, readable only by the user (0600; on Windows the file sits in the user's
 * profile); undefined removes one. The file is replaced as a whole, and what another pure saves meanwhile is kept. Throws, and writes
 * nothing, when there is a file that can't be read: the keys in it would be lost.
 */
export function saveCredentials(home: string, vars: Vars): string {
  const file = credentialsFile(home);
  credentialsToChange(home); // a file that can't be read: says so for the user
  sweepLeft(home);
  // Before, as the new file takes the mode of the old one.
  keepPrivate(file, "nothing was saved; change its rights or move it, then try again");
  changeFile(file, (text) => JSON.stringify({ ...parse(file, text), ...vars }, null, 2) + "\n");
  // Another program may have made it meanwhile, or the disk knows no rights.
  keepPrivate(file, "what you saved is in it; change its rights or move it");
  return file;
}
