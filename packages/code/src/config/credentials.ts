// API keys the first-run setup may save: ~/.pure/credentials.json, only when the user chose it. The environment
// always wins over a saved key.
import fs from "node:fs";
import path from "node:path";

export const KEY_VARS = { openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY" } as const;
export type SetupProvider = keyof typeof KEY_VARS;
/** Every variable that a built-in provider reads a key or token from. */
export const SECRET_VARS: Record<SetupProvider, readonly string[]> = {
  openai: [KEY_VARS.openai],
  anthropic: [KEY_VARS.anthropic, "ANTHROPIC_AUTH_TOKEN"],
};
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

/**
 * What the credentials file holds; empty when there is no file. Any other failure throws an error that names the file
 * and never quotes it: JSON.parse's own message would show a piece of a key.
 */
export function readCredentials(home: string): Record<string, unknown> {
  const file = credentialsFile(home);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code === "ENOENT") return {};
    throw new Error(`cannot read ${file} (${code})`);
  }
  let saved: unknown;
  try {
    saved = JSON.parse(text);
  } catch {
    // Reported below, without the parser's message.
  }
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) throw new Error(`${file} does not hold a JSON object`);
  return saved as Record<string, unknown>;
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

/**
 * Take a built-in provider's key and token out of `env` when nobody can tell where they belong: the environment sets
 * them without an endpoint, and an endpoint is saved without a key. An earlier version saved it so when the key came
 * from the environment, and sent that key there. The default endpoint may be wrong as well, so they go nowhere until
 * the user says which. A provider of the user's own that reads the same variable has no key then either. Returns the
 * endpoints' variables.
 */
function withhold(saved: Record<string, unknown>, env: Vars, file: string, warn: (msg: string) => void): Set<string> {
  const urls = new Set<string>();
  for (const provider of Object.keys(KEY_VARS) as SetupProvider[]) {
    const key = KEY_VARS[provider];
    const url = key.replace(/API_KEY$/, "BASE_URL");
    const held = SECRET_VARS[provider].filter((name) => env[name]);
    if (!saved[url] || saved[key] || env[url] || !held.length) continue;
    for (const name of held) delete env[name];
    urls.add(url);
    const [are, they] = held.length > 1 ? ["are", "they are"] : ["is", "it is"];
    warn(
      `${held.join(" and ")} in the environment ${are} not used: ${url} is saved without a key, so pure can't tell which endpoint ${they} for. ` +
        `Set ${url} in the environment too, or, for the default endpoint, remove it from ${file}`,
    );
  }
  return urls;
}

/**
 * A copy of the environment as the shell set it, to take before loadCredentials adds the saved keys: the next start gets
 * these again. Names are in upper case on Windows, where case does not matter.
 */
export function shellEnv(env: Vars): Vars {
  return process.platform === "win32" ? Object.fromEntries(Object.entries(env).map(([name, v]) => [name.toUpperCase(), v])) : { ...env };
}

/**
 * Put saved keys (and endpoints) into `env` where it has none; the environment always wins. An endpoint and its key
 * are used together or not at all, and a key that may belong to a saved endpoint is taken out of `env` (see
 * withhold), unless the environment is `settled`: a swarm worker's, whose lead has done all this. `warn` hears why
 * keys and endpoints are not used.
 */
export function loadCredentials(home: string, env: Vars, warn: (msg: string) => void = () => {}, settled = false): void {
  let saved: Record<string, unknown>;
  try {
    saved = readCredentials(home);
  } catch (err) {
    return warn(`${(err as Error).message}; saved keys are not used`);
  }
  const withheld = settled ? new Set<string>() : withhold(saved, env, credentialsFile(home), warn);
  const apart = new Set<string>();
  for (const url of Object.keys(saved).filter((name) => SAVED.test(name) && name.endsWith("_BASE_URL"))) {
    const key = url.replace(/BASE_URL$/, "API_KEY");
    const why = unpaired(url.replace(/_BASE_URL$/, ""), saved, env);
    if (!why) continue;
    apart.add(url).add(key);
    if (withheld.has(url)) continue; // said already
    if (!env[url] || !(env[key] || env[key.replace(/API_KEY$/, "AUTH_TOKEN")])) warn(why); // else the environment replaces both, as it should
  }
  for (const [name, v] of Object.entries(saved)) if (SAVED.test(name) && !apart.has(name) && typeof v === "string" && v && !env[name]) env[name] = v;
}

/** What the file holds, to be changed. Throws a message for the user when it can't be read: a new file would lose the keys in it. */
export function credentialsToChange(home: string): Record<string, unknown> {
  try {
    return readCredentials(home);
  } catch (err) {
    throw new Error(`${(err as Error).message}; nothing was saved, so the keys in it are not lost: fix or move the file, then try again`);
  }
}

/**
 * Save keys (and endpoints) by variable, readable only by the user (0600; on Windows the file sits in the user's
 * profile); undefined removes one. Throws, and writes nothing, when there is a file that can't be read: the keys in it would be lost.
 */
export function saveCredentials(home: string, vars: Vars): string {
  const file = credentialsFile(home);
  const saved = credentialsToChange(home);
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ ...saved, ...vars }, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}
