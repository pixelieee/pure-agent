// Settings files: ~/.pure/config.json for the user (PURE_HOME replaces ~/.pure) and .pure/config.json
// in the project. A project file overrides the user file; environment variables and flags override
// both. Only settings live here, never keys: provider, model, effort, theme and mode.
import fs from "node:fs";
import path from "node:path";

export interface PureConfig {
  provider?: string;
  /** Model id, without the provider prefix. */
  model?: string;
  effort?: string;
  theme?: "dark" | "light";
  mode?: "ask" | "accept-edits" | "plan" | "auto";
  /** How thinking shows in the TUI while it happens (/thinking). */
  thinking?: "full" | "brief" | "hide";
}

const FIELDS: { [K in keyof PureConfig]-?: (v: unknown) => boolean } = {
  provider: (v) => typeof v === "string" && /^[\w-]+$/.test(v),
  model: (v) => typeof v === "string" && v.length > 0 && !/\s/.test(v),
  effort: (v) => typeof v === "string" && /^[a-z]+$/.test(v),
  theme: (v) => v === "dark" || v === "light",
  mode: (v) => v === "ask" || v === "accept-edits" || v === "plan" || v === "auto",
  thinking: (v) => v === "full" || v === "brief" || v === "hide",
};

export const userConfigFile = (home: string) => path.join(home, "config.json");
export const projectConfigFile = (cwd: string) => path.join(cwd, ".pure", "config.json");

/** One file's settings; unknown or malformed fields are left out and reported through `warn`. */
export function readConfig(file: string, warn: (msg: string) => void = () => {}): PureConfig {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") warn(`${file} is not valid JSON; it is ignored`);
    return {};
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return (warn(`${file} should hold a JSON object; it is ignored`), {});
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    const ok = Object.hasOwn(FIELDS, k) ? FIELDS[k as keyof PureConfig] : undefined;
    if (ok && ok(v)) out[k] = v;
    else warn(`${file}: ${ok ? `bad value for "${k}"` : `unknown setting "${k}"`}, ignored`);
  }
  return out as PureConfig;
}

/** The user file, then the project file over it. */
export function loadConfig(home: string, cwd: string, warn?: (msg: string) => void): PureConfig {
  return { ...readConfig(userConfigFile(home), warn), ...readConfig(projectConfigFile(cwd), warn) };
}

/** Merge settings into the user file (other fields are kept). The file is private to the user. */
export function saveUserConfig(home: string, patch: PureConfig): void {
  const file = userConfigFile(home);
  const next = { ...readConfig(file), ...patch };
  fs.mkdirSync(home, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, JSON.stringify(next, null, 2) + "\n", { mode: 0o600 });
}
