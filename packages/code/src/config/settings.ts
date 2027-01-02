// Settings files: ~/.pure/config.json for the user (PURE_HOME replaces ~/.pure) and .pure/config.json
// in the project. A project file overrides the user file, within limits (readConfigs, mergeConfigs); environment variables and flags override
// both. Only settings live here, never keys: provider, model, effort, preset, theme and mode, and the user's own
// providers (each names the variable that holds its key).
import path from "node:path";
import { isBuiltin, type CustomProviders } from "@pure-agent/ai";
import { changeJson } from "../common/change-file.js";
import { jsonProblem } from "../common/json-problem.js";
import { readText } from "../common/read-text.js";
import { inRepo } from "../common/repo-root.js";
import { SAVED, sameVariable, unreadSavedKeys } from "./credentials.js";

/** Presets are named after the package whose layer they run: @pure-agent/core, @pure-agent/code. */
export const PRESETS = ["core", "code"] as const;
export type Preset = (typeof PRESETS)[number];

/** What Enter does with a message while a task runs: put it into the task, or keep it for after. */
export type EnterWhileRunning = "steer" | "queue";

export interface PureConfig {
  provider?: string;
  /** Model id, without the provider prefix. */
  model?: string;
  effort?: string;
  /** Which layer pure runs as: `core` (only @pure-agent/core's tools) or `code` (all of pure, the default). */
  preset?: Preset;
  theme?: "dark" | "light";
  mode?: "ask" | "accept-edits" | "plan" | "auto";
  /** How thinking shows in the TUI while it happens (/view). */
  thinking?: "full" | "brief" | "hide";
  /** The colour scheme (/view): pure, classic, one-dark, dracula, ... */
  scheme?: string;
  /** Tool cards: their first lines (Ctrl+O prints the rest), or all of the output (/view). */
  toolOutput?: "brief" | "full";
  /** Providers the user adds: name → API, base URL, key variable, default model. User file only. */
  providers?: CustomProviders;
  /** Hooks, in Claude Code's shape: read from each file separately by config/hooks.ts, never merged. */
  hooks?: Record<string, unknown>;
  /** Skills: more directories to look for SKILL.md in (e.g. "~/.claude/skills"), and the names of those turned off (user file only). */
  skills?: { paths?: string[]; disabled?: string[] };
  /** The repeat guard (session/repeat-guard.ts): false turns it off; the fields change its numbers. */
  repeatGuard?: false | { notices?: number[]; stopAt?: number | false; exempt?: string[]; resetAfter?: string[] };
  /** More names protected at any depth (session/protected-paths.ts); they add to the built-in list. User file only. */
  protectedPaths?: string[];
  /**
   * The shell the `shell` tool runs in: a path to bash or PowerShell, or the name of one on PATH ("pwsh").
   * By default bash; on Windows, Git for Windows' bash, else Windows PowerShell. User file only.
   */
  shell?: string;
  /**
   * Swarm mode (session/swarm.ts): how many workers are busy at once (default 4), and the tokens all of them may use
   * together in a conversation (input not read from the cache, and output; default no limit). User file only.
   */
  swarm?: { workers?: number; tokens?: number };
  /**
   * The model (`provider/model`) and the effort of built-in agents and of the user's own, by name; they go before the
   * agent's file (session/agents.ts). What they say is checked when the agent is used. User file only.
   */
  agents?: Record<string, { model?: string; effort?: string }>;
  /** Memory (config/memory.ts): false gives the model none, "ask" lets it save nothing by itself. User file only. */
  memory?: boolean | "ask";
  /** Whether the model is reminded to talk with the user while it works (/narrate). By default for a client that shows the list of steps. User file only. */
  narrate?: boolean;
  /** What Enter does with a message while a task runs, in the TUI: "steer" (default) puts it into the task, "queue" keeps it for after. User file only. */
  enterWhileRunning?: EnterWhileRunning;
  /** Compaction: `auto` (default true) compacts before a request past the window less `reserveTokens`. */
  compaction?: { auto?: boolean; reserveTokens?: number };
  /** No setting: what reading the files found out. */
  notes?: ConfigNotes;
}

/** What is known of the settings files besides the settings. */
export interface ConfigNotes {
  /** The user's own providers that can't be used, and why. */
  badProviders?: Record<string, string>;
  /** The user's file may name a provider, but which one can't be told: what is wrong, and in which field when it is one. */
  unread?: { setting?: "provider" | "model"; what: string; why: string };
  /** The project's settings file when it has a `provider` or a `model`, which of them, and what the user has saved instead. */
  project?: { file: string; provider: boolean; model: boolean; user: Pick<PureConfig, "provider" | "model"> };
  /** The providers' `keyEnv` names that credentials.json has a value for, and that loadCredentials() does not read: not like `RELAY_API_KEY`. */
  unreadKeys?: string[];
}

const PROVIDER_FIELDS: Record<string, (v: unknown) => boolean> = {
  api: (v) => v === "chat" || v === "responses" || v === "anthropic",
  baseURL: (v) => typeof v === "string" && /^https?:\/\/\S+$/.test(v),
  keyEnv: (v) => typeof v === "string" && /^[A-Za-z_]\w*$/.test(v),
  model: (v) => typeof v === "string" && v.length > 0 && !/\s/.test(v),
};
/** An object from a JSON file, not a list. */
export const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
/** What is wrong with one of the user's own providers; undefined when nothing is. Never says a value: it may be a key. */
function providerProblem(name: string, p: unknown): string | undefined {
  if (!/^[\w-]+$/.test(name)) return "a name has letters, digits, _ and - only";
  if (isBuiltin(name)) return "the name of a built-in provider";
  if (!isObject(p)) return "expected an object";
  for (const [k, x] of Object.entries(p)) {
    if (!Object.hasOwn(PROVIDER_FIELDS, k)) return `unknown field "${k}"`;
    if (!PROVIDER_FIELDS[k]!(x)) return `bad value for "${k}"`;
  }
  const missing = ["api", "baseURL"].filter((k) => p[k] === undefined);
  return missing.length ? `it needs ${missing.map((k) => `"${k}"`).join(" and ")}` : undefined;
}
const validProviders = (v: unknown): boolean => isObject(v) && Object.entries(v).every(([name, p]) => !providerProblem(name, p));

/** The providers in a JSON text, checked as those in the settings are; undefined if it is anything else. */
export function parseProviders(json: string): PureConfig["providers"] {
  try {
    const v: unknown = JSON.parse(json);
    return validProviders(v) ? (v as PureConfig["providers"]) : undefined;
  } catch {
    return undefined;
  }
}

const validAgent = (v: unknown): boolean =>
  isObject(v) && Object.entries(v).every(([k, x]) => (k === "model" || k === "effort") && typeof x === "string" && /^\S+$/.test(x));

/** The name of a setting. */
export type SettingName = Exclude<keyof PureConfig, "notes">;

const FIELDS: { [K in SettingName]: (v: unknown) => boolean } = {
  provider: (v) => typeof v === "string" && /^[\w-]+$/.test(v),
  model: (v) => typeof v === "string" && v.length > 0 && !/\s/.test(v),
  effort: (v) => typeof v === "string" && /^[a-z]+$/.test(v),
  preset: (v) => (PRESETS as readonly unknown[]).includes(v),
  theme: (v) => v === "dark" || v === "light",
  mode: (v) => v === "ask" || v === "accept-edits" || v === "plan" || v === "auto",
  thinking: (v) => v === "full" || v === "brief" || v === "hide",
  toolOutput: (v) => v === "brief" || v === "full",
  scheme: (v) => typeof v === "string" && /^[a-z0-9-]+$/.test(v),
  providers: validProviders,
  hooks: isObject,
  protectedPaths: (v) => Array.isArray(v) && v.every((n) => typeof n === "string" && /^[^/\\\s][^/\\]*$/.test(n)),
  repeatGuard: (v) =>
    v === false ||
    (isObject(v) &&
      Object.entries(v).every(([k, x]) =>
        k === "notices"
          ? Array.isArray(x) && x.every(Number.isInteger)
          : k === "stopAt"
            ? x === false || Number.isInteger(x)
            : (k === "exempt" || k === "resetAfter") && Array.isArray(x) && x.every((n) => typeof n === "string"),
      )),
  shell: (v) => typeof v === "string" && v.trim().length > 0,
  swarm: (v) =>
    isObject(v) &&
    Object.entries(v).every(([k, x]) =>
      k === "workers"
        ? Number.isInteger(x) && (x as number) >= 1 && (x as number) <= 16
        : k === "tokens"
          ? Number.isInteger(x) && (x as number) >= 1
          : false,
    ),
  agents: (v) => isObject(v) && Object.values(v).every(validAgent),
  memory: (v) => typeof v === "boolean" || v === "ask",
  narrate: (v) => typeof v === "boolean",
  enterWhileRunning: (v) => v === "steer" || v === "queue",
  compaction: (v) =>
    isObject(v) &&
    Object.entries(v).every(([k, x]) =>
      k === "auto"
        ? typeof x === "boolean"
        : k === "reserveTokens"
          ? Number.isInteger(x) && (x as number) >= 1_024 && (x as number) <= 1_000_000
          : false,
    ),
  skills: (v) =>
    isObject(v) &&
    Object.entries(v).every(
      ([k, x]) => (k === "paths" || k === "disabled") && Array.isArray(x) && x.every((p) => typeof p === "string" && p.length > 0),
    ),
};

/** Whether `value` is one that a settings file may give this field. */
export const isSetting = (key: SettingName, value: unknown): boolean => FIELDS[key](value);

/** A `thinking` value as typed for /view or PURE_THINKING; `show` is the old name for full. */
export function thinkingView(v: string | undefined): PureConfig["thinking"] {
  const name = v?.trim().toLowerCase() === "show" ? "full" : v?.trim().toLowerCase();
  return isSetting("thinking", name) ? (name as PureConfig["thinking"]) : undefined;
}

export const userConfigFile = (home: string) => path.join(home, "config.json");
export const projectConfigFile = (cwd: string) => path.join(cwd, ".pure", "config.json");

/** The object in a settings file, empty when there is no file; or what is wrong with the file. */
function objectIn(file: string): { raw: Record<string, unknown> } | { raw?: undefined; problem: string } {
  let text: string;
  try {
    text = readText(file);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    return code === "ENOENT" ? { raw: {} } : { problem: `cannot be read (${code})` };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { problem: `is ${jsonProblem(text)}` };
  }
  return isObject(raw) ? { raw } : { problem: "should hold a JSON object" };
}

/** One file's settings; unknown or malformed fields are left out and reported through `warn`. */
export function readConfig(file: string, warn: (msg: string) => void = () => {}): PureConfig {
  const got = objectIn(file);
  if (got.raw) return usable(got.raw, (msg, taken = "ignored") => warn(`${file}: ${msg}, ${taken}`), file);
  warn(`${file} ${got.problem}; it is ignored`);
  return { notes: { unread: { what: file, why: `it ${got.problem}` } } };
}

/**
 * The user's `agents` setting as the file has it now, and what is wrong with it through `warn`. While the file can't be
 * read, it stays as it `was`: an agent does not change its model because of a comma.
 */
export function readAgentSettings(home: string, was: PureConfig["agents"], warn: (msg: string) => void): PureConfig["agents"] {
  const file = userConfigFile(home);
  const got = objectIn(file);
  if (!got.raw) {
    warn(`${file} ${got.problem}; it is ignored`);
    return was;
  }
  const { raw } = got;
  return raw.agents === undefined ? undefined : usable({ agents: raw.agents }, (msg) => warn(`${file}: ${msg}, ignored`)).agents;
}

/** What a file says of the provider when that can't be used as it is written; a field that is empty names none. */
function unreadIn({ provider, model }: Record<string, unknown>, file: string): ConfigNotes["unread"] {
  if (FIELDS.provider(provider)) return undefined;
  if (provider !== undefined && provider !== null && provider !== "")
    return { setting: "provider", what: `"provider" in ${file}`, why: "a provider's name has letters, digits, _ and - only" };
  if (typeof model !== "string" || !model.includes("/") || FIELDS.model(model)) return undefined;
  return { setting: "model", what: `"model" in ${file}`, why: "a model's name has no spaces" };
}

/** The settings in the object of `file`; unknown or malformed fields are left out and reported through `warn`, with what is taken instead, if anything. */
export function usable(raw: Record<string, unknown>, warn: (msg: string, taken?: string) => void = () => {}, file = "config.json"): PureConfig {
  const out: Record<string, unknown> = {};
  const notes: ConfigNotes = {};
  for (const [k, given] of Object.entries(raw)) {
    let v = given;
    if (k === "providers" && isObject(v)) {
      // One bad entry does not take the others with it.
      const bad = new Map(Object.entries(v).map(([name, p]) => [name, providerProblem(name, p)]));
      for (const [name, problem] of bad) if (problem) warn(`providers.${name}: ${problem}`);
      const badProviders = Object.fromEntries([...bad].flatMap(([name, problem]) => (problem ? [[name, problem]] : [])));
      if (Object.keys(badProviders).length) notes.badProviders = badProviders;
      v = Object.fromEntries(Object.entries(v).filter(([name]) => !bad.get(name)));
    }
    const ok = Object.hasOwn(FIELDS, k) ? FIELDS[k as SettingName] : undefined;
    if (ok?.(v)) out[k] = k === "shell" ? (v as string).trim() : v;
    else if (k === "agents" && isObject(v)) {
      // One agent's bad entry says nothing about the others.
      const bad = Object.keys(v).filter((name) => !validAgent(v[name]));
      for (const name of bad) warn(`bad value for "agents.${name}"`);
      out[k] = Object.fromEntries(Object.entries(v).filter(([name]) => !bad.includes(name)));
    } else if (k === "memory") {
      // Whoever set it wanted less than the default.
      out[k] = "ask";
      warn('bad value for "memory"', '"ask" is taken');
    } else warn(ok ? `bad value for "${k}"` : `unknown setting "${k}"`);
  }
  const unread = unreadIn(raw, file);
  if (unread) notes.unread = unread;
  if (Object.keys(notes).length) out.notes = notes;
  return out as PureConfig;
}

/** The permission modes that a file can set, the strictest first. */
const MODES_BY_STRICTNESS = ["plan", "ask", "accept-edits", "auto"] as const;
const DEFAULT_MODE = "ask";

/**
 * What each settings file gives. Providers come from the user file only: a project's could send the user's keys to a
 * host of its choosing. So does the shell: a project's could run its own program. A project's mode counts when it is at
 * least as strict as the user's.
 */
export function readConfigs(home: string, cwd: string, warn: (msg: string) => void = () => {}): { user: PureConfig; project: PureConfig } {
  // Started in the folder that holds ~/.pure, there is one file, and it is the user's.
  const same = path.resolve(projectConfigFile(cwd)) === path.resolve(userConfigFile(home));
  const project = same ? {} : readConfig(projectConfigFile(cwd), warn);
  // A project's file can't point the user's keys elsewhere, lift the protection of its own config, or pick
  // the program every command runs through, or spend more of the user's tokens at once, or with another model, or
  // turn the user's memory on or off, or how much the model talks, or what a key does.
  for (const key of ["providers", "protectedPaths", "shell", "swarm", "agents", "memory", "narrate", "enterWhileRunning"] as const)
    if (project[key] !== undefined) {
      warn(`${projectConfigFile(cwd)}: "${key}" is only read from ${userConfigFile(home)}, ignored`);
      delete project[key];
    }
  if (project.skills?.disabled) {
    warn(`${projectConfigFile(cwd)}: "skills.disabled" is only read from ${userConfigFile(home)}, ignored`);
    delete project.skills.disabled;
  }
  const user = readConfig(userConfigFile(home), warn);
  const unloadable = Object.values(user.providers ?? {}).flatMap((p) => (p.keyEnv && !SAVED.test(p.keyEnv) ? [p.keyEnv] : []));
  if (unloadable.length) {
    const saved = unreadSavedKeys(home);
    const unreadKeys = unloadable.filter((name) => saved.some((s) => sameVariable(s, name)));
    if (unreadKeys.length) user.notes = { ...user.notes, unreadKeys };
  }
  // The file as a whole can't be read: it may say so, or more. A provider that can't be used is noted there too.
  if (user.notes?.unread && !user.notes.unread.setting) user.memory = "ask";
  const mine = user.mode ?? DEFAULT_MODE;
  if (project.mode && MODES_BY_STRICTNESS.indexOf(project.mode) > MODES_BY_STRICTNESS.indexOf(mine)) {
    warn(`${projectConfigFile(cwd)}: "mode" can only be stricter than yours (${mine}), ignored`);
    delete project.mode;
  }
  if (project.skills?.paths) {
    const [ours, others] = [[] as string[], [] as string[]];
    for (const p of project.skills.paths) (inRepo(cwd, p) ? ours : others).push(p);
    for (const p of others)
      warn(`${projectConfigFile(cwd)}: "skills.paths" can only name directories of the repository: ${JSON.stringify(p)} is ignored`);
    project.skills = { ...project.skills, paths: ours };
  }
  delete project.notes; // about providers of its own, which do not count
  if (project.provider || project.model)
    project.notes = {
      project: {
        file: projectConfigFile(cwd),
        provider: !!project.provider,
        model: !!project.model,
        user: { provider: user.provider, model: user.model },
      },
    };
  return { user, project };
}

/** The settings in effect: the project's over the user's, but both files' `skills.paths`, the user's first. */
export function mergeConfigs({ user, project }: { user: PureConfig; project: PureConfig }): PureConfig {
  const paths = [...new Set([...(user.skills?.paths ?? []), ...(project.skills?.paths ?? [])])];
  const notes = { ...user.notes, ...project.notes };
  return { ...user, ...project, ...(paths.length ? { skills: { paths } } : {}), ...(Object.keys(notes).length ? { notes } : {}) };
}

/** The settings in effect, without the hooks. */
export function loadConfig(home: string, cwd: string, warn: (msg: string) => void = () => {}): PureConfig {
  const merged = mergeConfigs(readConfigs(home, cwd, warn));
  delete merged.hooks; // see config/hooks.ts: a project's hooks never replace the user's
  return merged;
}

/**
 * Merge settings into the user file: other fields are kept, and one that is undefined in the patch is removed. A `patch`
 * that goes by what the file holds, with all of its fields, is a function; it is called again when another pure has
 * changed the file meanwhile. The file is private to the user. Throws, and writes nothing, when there is a file that
 * can't be read, or when `patch` throws.
 */
export function saveUserConfig(home: string, patch: PureConfig | ((saved: Record<string, unknown>) => PureConfig)): void {
  changeJson(userConfigFile(home), (was) => ({ ...was, ...(typeof patch === "function" ? patch(was) : patch) }));
}
