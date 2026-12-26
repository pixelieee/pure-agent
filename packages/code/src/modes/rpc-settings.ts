// The user's settings over --rpc: `settings` says for each field what the next start of pure uses and why, and
// `save_settings` changes single fields of ~/.pure/config.json. This process keeps what it started with (`set` changes that).
// Keys and base URLs are no settings here: `setup` takes them, and nothing shows them.
import { EFFORT_LEVELS, isProvider, resolveModel, type Effort } from "@pure-agent/ai";
import { findShell } from "@pure-agent/core";
import { loadCredentials } from "../config/credentials.js";
import { pureHome } from "../config/paths.js";
import { defaultModel, savedDefault, startProvider } from "../config/providers.js";
import {
  isSetting,
  projectConfigFile,
  readConfigs,
  saveUserConfig,
  thinkingView,
  userConfigFile,
  userConfigToChange,
  type PureConfig,
} from "../config/settings.js";
import { REPEAT_GUARD_DEFAULTS, repeatGuard } from "../session/repeat-guard.js";
import { SWARM_DEFAULTS } from "../session/swarm.js";
import type { ModeContext } from "./context.js";
import type { RpcMessage, RpcRequest } from "./rpc-message.js";

/** The settings a client sees and may change: a field of the settings file, or one field inside it. */
const NAMES = [
  "provider",
  "model",
  "effort",
  "mode",
  "thinking",
  "toolOutput",
  "compaction.auto",
  "compaction.reserveTokens",
  "repeatGuard",
  "protectedPaths",
  "shell",
  "swarm.workers",
  "swarm.tokens",
] as const;
type Name = (typeof NAMES)[number];

/** A setting as the next start has it. */
interface Shown {
  /** null: none, as `swarm.tokens` without a limit. */
  value: unknown;
  source: "user" | "project" | "environment" | "default";
  /** The environment variable it comes from. */
  variable?: string;
  /** What the user's file says, also when something else wins; absent when it says nothing. */
  user?: unknown;
}

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const split = (name: Name) => name.split(".") as [key: keyof PureConfig, sub?: string];

/** The field `name` in one file's settings. */
function fieldOf(config: PureConfig, name: Name): unknown {
  const [key, sub] = split(name);
  const v = config[key];
  return sub ? (v as Record<string, unknown> | undefined)?.[sub] : v;
}

/** The `settings` line. Read anew each time: another pure, or an editor, may have changed the files. */
function settingsOf(ctx: ModeContext) {
  const [home, { cwd }] = [pureHome(), ctx.session.agent.executor];
  const problems: string[] = [];
  const { user, project } = readConfigs(home, cwd, (msg) => problems.push(msg));
  const config: PureConfig = { ...user, ...project };
  // The next start's environment: without the keys that were given to this process only.
  const env = { ...ctx.shell };
  loadCredentials(home, env);

  const row = (name: Name, value: unknown, variable?: string): Shown => {
    const saved = fieldOf(user, name);
    // A project's `compaction` replaces the user's as a whole, also the fields that it does not have.
    const theirs = project[split(name)[0]] !== undefined && (fieldOf(project, name) ?? saved) !== undefined;
    return {
      value: value ?? null,
      source: variable ? "environment" : theirs ? "project" : saved !== undefined ? "user" : "default",
      ...(variable ? { variable } : {}),
      ...(saved !== undefined ? { user: saved } : {}),
    };
  };
  /** For a value that neither file gave, although one may have the field. */
  const byDefault = (name: Name, value: unknown): Shown => ({ ...row(name, value), source: "default" });

  const model = (): Pick<Record<Name, Shown>, "provider" | "model"> => {
    const none = { provider: byDefault("provider", null), model: byDefault("model", null) };
    const credentials = ctx.credentials !== null || !!env.ANTHROPIC_API_KEY;
    try {
      const sel = startProvider({}, env, config, credentials);
      if (sel.provider === "anthropic" && !credentials) return none;
      const kept = savedDefault(config, env);
      const id = sel.model && sel.provider === "anthropic" ? resolveModel(sel.model) : sel.model;
      const variable = sel.modelFrom === "PURE_MODEL" && !env.PURE_MODEL ? undefined : sel.modelFrom;
      return {
        provider: env.PURE_PROVIDER
          ? row("provider", sel.provider, "PURE_PROVIDER")
          : kept.provider
            ? row("provider", sel.provider)
            : sel.why.startsWith("PURE_MODEL") && env.PURE_MODEL
              ? row("provider", sel.provider, "PURE_MODEL")
              : byDefault("provider", sel.provider),
        model: sel.modelFrom ? row("model", id, variable) : byDefault("model", id),
      };
    } catch (err) {
      problems.push((err as Error).message); // PURE_PROVIDER names a provider that is gone
      return none;
    }
  };
  const thinking = thinkingView(env.PURE_THINKING);
  const guard = config.repeatGuard;
  const settings: Record<Name, Shown> = {
    ...model(),
    effort: row("effort", env.PURE_EFFORT || (config.effort ?? "high"), env.PURE_EFFORT ? "PURE_EFFORT" : undefined),
    mode: row("mode", config.mode ?? "ask"),
    thinking: row("thinking", thinking ?? config.thinking ?? "full", thinking && "PURE_THINKING"),
    toolOutput: row("toolOutput", config.toolOutput ?? "brief"),
    "compaction.auto": row("compaction.auto", config.compaction?.auto ?? true),
    "compaction.reserveTokens": row("compaction.reserveTokens", config.compaction?.reserveTokens),
    repeatGuard: row("repeatGuard", guard === false ? false : { ...REPEAT_GUARD_DEFAULTS, exempt: [], resetAfter: [], ...guard }),
    protectedPaths: row("protectedPaths", config.protectedPaths ?? []),
    shell: row("shell", config.shell ?? findShell().path),
    "swarm.workers": row("swarm.workers", config.swarm?.workers ?? SWARM_DEFAULTS.workers),
    "swarm.tokens": row("swarm.tokens", config.swarm?.tokens),
  };
  return { type: "settings", file: userConfigFile(home), projectFile: projectConfigFile(cwd), settings, problems };
}

/** What the user's file gets for the fields of a `save_settings` line. Throws when one can't be saved. */
function changesOf(ctx: ModeContext, msg: RpcMessage): PureConfig {
  const wanted = msg.settings;
  if (!isObject(wanted) || !Object.keys(wanted).length) throw new Error('save_settings needs an object "settings" with the fields to change');
  const home = pureHome();
  const saved = userConfigToChange(home);
  const changes: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(wanted)) {
    if (!(NAMES as readonly string[]).includes(name)) throw new Error(`no setting "${name}" to save here: it is one of ${NAMES.join(", ")}`);
    const [key, sub] = split(name as Name);
    if (value !== null && !isSetting(key, sub ? { [sub]: value } : value)) throw new Error(`bad value for "${name}"`);
    if (!sub) {
      changes[key] = value ?? undefined;
      continue;
    }
    const was = key in changes ? changes[key] : saved[key];
    const { [sub]: _, ...rest } = isObject(was) ? was : {};
    const next = value === null ? rest : { ...rest, [sub]: value };
    if (!isSetting(key, next)) throw new Error(`"${key}" in ${userConfigFile(home)} has a bad value besides "${sub}": fix it there first`);
    changes[key] = Object.keys(next).length ? next : undefined;
  }
  // The file takes these, and the next start would stop at them.
  const { effort, repeatGuard: guard } = changes as PureConfig;
  if (effort !== undefined && !EFFORT_LEVELS.includes(effort as Effort)) throw new Error(`effort is one of ${EFFORT_LEVELS.join(", ")}`);
  if (guard) repeatGuard(guard);
  if ("provider" in changes || "model" in changes) checkModel(readConfigs(home, ctx.session.agent.executor.cwd).user, changes);
  return changes;
}

/** A provider and its model belong together: neither may be left with the other one's. */
function checkModel(user: PureConfig, changes: PureConfig): void {
  if ("provider" in changes && changes.provider !== user.provider && !("model" in changes))
    throw new Error('another "provider" needs its "model" too, or null for the provider\'s default');
  const { provider, model, providers } = { ...user, ...changes };
  if (!provider) return;
  if (!isProvider(provider, providers)) throw new Error(`there is no provider ${provider}: setup adds one`);
  if (!model && !defaultModel(provider, providers)) throw new Error(`${provider} has no default model: "model" needs an id`);
}

/** The requests about the settings. Also while a task runs: they touch the file only. */
export const SETTINGS_REQUESTS: Record<string, RpcRequest> = {
  settings: { run: settingsOf },

  save_settings: {
    run(ctx, msg) {
      saveUserConfig(pureHome(), changesOf(ctx, msg));
      return settingsOf(ctx);
    },
  },
};
