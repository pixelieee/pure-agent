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

/** Put saved keys (and endpoints) into `env` where it has none; the environment always wins. `warn` hears why the file is not used. */
export function loadCredentials(home: string, env: Record<string, string | undefined>, warn: (msg: string) => void = () => {}): void {
  let saved: Record<string, unknown>;
  try {
    saved = readCredentials(home);
  } catch (err) {
    return warn(`${(err as Error).message}; saved keys are not used`);
  }
  for (const [name, v] of Object.entries(saved)) if (SAVED.test(name) && typeof v === "string" && v && !env[name]) env[name] = v;
}

/**
 * Save keys (and endpoints) by variable, readable only by the user (0600; on Windows the file sits in the user's
 * profile). Throws, and writes nothing, when there is a file that can't be read: the keys in it would be lost.
 */
export function saveCredentials(home: string, vars: Record<string, string>): string {
  const file = credentialsFile(home);
  let saved: Record<string, unknown>;
  try {
    saved = readCredentials(home);
  } catch (err) {
    throw new Error(`${(err as Error).message}; nothing was saved, so the keys in it are not lost: fix or move the file, then try again`);
  }
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify({ ...saved, ...vars }, null, 2) + "\n", { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  return file;
}
