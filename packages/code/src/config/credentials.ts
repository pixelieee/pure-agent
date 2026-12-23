// API keys the first-run setup may save: ~/.pure/credentials.json, only when the user chose it. The environment
// always wins over a saved key.
import fs from "node:fs";
import path from "node:path";

export const KEY_VARS = { openai: "OPENAI_API_KEY", anthropic: "ANTHROPIC_API_KEY" } as const;
export type SetupProvider = keyof typeof KEY_VARS;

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
const SAVED = /^[A-Z][A-Z0-9_]*_(API_KEY|BASE_URL)$/;

/**
 * Put saved keys (and endpoints) into `env` where it has none; the environment always wins.
 * `extra` allows custom `keyEnv` names declared in the user's config.
 */
export function loadCredentials(home: string, env: Record<string, string | undefined>, extra?: Iterable<string>): void {
  let saved: unknown;
  try {
    saved = JSON.parse(fs.readFileSync(credentialsFile(home), "utf8"));
  } catch {
    return;
  }
  if (!saved || typeof saved !== "object") return;
  const allowed = new Set(extra);
  for (const [name, v] of Object.entries(saved))
    if ((SAVED.test(name) || allowed.has(name)) && typeof v === "string" && v && !env[name]) env[name] = v;
}

/** Save one key, readable only by the user (0600; on Windows the file sits in the user's profile). */
export function saveCredential(home: string, name: string, key: string): string {
  const file = credentialsFile(home);
  let saved: Record<string, string> = {};
  try {
    saved = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    // A new file.
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ ...saved, [name]: key }, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}
