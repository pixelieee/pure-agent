// The user's settings over --rpc: `settings` says for each field what the next start of pure uses and why, and
// `save_settings` changes single fields of ~/.pure/config.json. This process keeps what it started with (`set` changes that).
// Keys and base URLs are no settings here: `setup` takes them, and nothing shows them.
import path from "node:path";
import { isProvider, resolveModel, type Env } from "@pure-agent/ai";
import { findProgram, findShell } from "@pure-agent/core";
import { loadCredentials, resolveLegacyCredentials } from "../config/credentials.js";
import { pureHome } from "../config/paths.js";
import { defaultModel, startProvider, unusable } from "../config/providers.js";
import {
  isSetting,
  mergeConfigs,
  projectConfigFile,
  readConfigs,
  saveUserConfig,
  thinkingView,
  usable,
  userConfigFile,
  type PureConfig,
  type SettingName,
} from "../config/settings.js";
import { REPEAT_GUARD_DEFAULTS } from "../session/repeat-guard.js";
import { startEffort, startGuard, startModel } from "../session/start.js";
import { SWARM_DEFAULTS } from "../session/swarm-options.js";
import { anthropicReady, type ModeContext } from "./context.js";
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
  "memory",
  "narrate",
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
const split = (name: Name) => name.split(".") as [key: SettingName, sub?: string];

/** The field `name` in one file's settings. */
function fieldOf(config: PureConfig, name: Name): unknown {
  const [key, sub] = split(name);
  const v = config[key];
  return sub ? (v as Record<string, unknown> | undefined)?.[sub] : v;
}

/** The environment of the next start: without the keys that were given to this process only. */
function nextEnv(ctx: ModeContext, home: string, { providers }: PureConfig): Env {
  const env: Env = { ...ctx.shell };
  loadCredentials(home, env);
  // Names are in upper case there, and a provider may write its variable in any case.
  if (process.platform === "win32") for (const { keyEnv } of Object.values(providers ?? {})) if (keyEnv) env[keyEnv] ??= env[keyEnv.toUpperCase()];
  return env;
}

/** Whether the next start finds credentials for Anthropic. */
const anthropicAt = ({ credentials }: ModeContext, env: Env) => anthropicReady({ credentials, env });

/** What `f` throws, for the user; undefined when it does not. */
function problemOf(f: () => unknown): string | undefined {
  try {
    f();
    return undefined;
  } catch (err) {
    return (err as Error).message;
  }
}

/** The `settings` line. Read anew each time: another pure, or an editor, may have changed the files. */
function settingsOf(ctx: ModeContext) {
  const [home, { cwd }] = [pureHome(), ctx.session.agent.executor];
  const problems: string[] = [];
  const { user, project } = readConfigs(home, cwd, (msg) => problems.push(msg));
  const config = mergeConfigs({ user, project });
  const env = nextEnv(ctx, home, user);
  config.providers = resolveLegacyCredentials(home, env, user.providers, ctx.shell);
  const credentials = anthropicAt(ctx, env);
  // What the next start would stop at.
  for (const check of [() => startEffort(undefined, env, config), () => startGuard(config), () => startModel({}, env, config, credentials)])
    problems.push(...[problemOf(check)].filter((p) => p !== undefined));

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

  // A project's provider that can't be used does not count, nor does its model.
  const chosen = (() => {
    try {
      return startProvider({}, env, config, credentials);
    } catch {
      return undefined; // among the problems
    }
  })();
  if (chosen?.project) problems.push(chosen.project.says);
  if (chosen?.project?.used === false) {
    delete project.provider;
    delete project.model;
  }

  const model = (): Pick<Record<Name, Shown>, "provider" | "model"> => {
    const none = { provider: byDefault("provider", null), model: byDefault("model", null) };
    const sel = chosen;
    if (!sel || (sel.provider === "anthropic" && !credentials)) return none;
    const id = sel.model && sel.provider === "anthropic" ? resolveModel(sel.model) : sel.model;
    const variable = sel.modelFrom === "PURE_MODEL" && !env.PURE_MODEL ? undefined : sel.modelFrom;
    return {
      provider: env.PURE_PROVIDER
        ? row("provider", sel.provider, "PURE_PROVIDER")
        : sel.setting === "provider"
          ? row("provider", sel.provider)
          : sel.why.startsWith("PURE_MODEL") && env.PURE_MODEL
            ? row("provider", sel.provider, "PURE_MODEL")
            : // Named by the saved model, as `openai/…`, or by nothing.
              { ...byDefault("provider", sel.provider), ...(sel.setting === "model" ? { source: row("model", id).source } : {}) },
      model: sel.modelFrom ? row("model", id, variable) : byDefault("model", id),
    };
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
    memory: row("memory", config.memory ?? true),
    narrate: row("narrate", config.narrate ?? !!ctx.opt.checklist),
  };
  return { type: "settings", file: userConfigFile(home), projectFile: projectConfigFile(cwd), settings, problems };
}

/** What the user's file, which holds `saved`, gets for the fields of a `save_settings` line. Throws when one can't be saved. */
function changesOf(ctx: ModeContext, msg: RpcMessage, saved: Record<string, unknown>): PureConfig {
  const wanted = msg.settings;
  if (!isObject(wanted) || !Object.keys(wanted).length) throw new Error('save_settings needs an object "settings" with the fields to change');
  const home = pureHome();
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
  if ("effort" in changes) startEffort(undefined, {}, changes);
  if ("repeatGuard" in changes) startGuard(changes);
  if (changes.shell !== undefined) checkShell(changes.shell as string);
  if ("provider" in changes || "model" in changes) checkModel(ctx, usable(saved), changes);
  return changes;
}

/** The shell has to be there, looked for as when a command runs. A relative path would be another program in each directory. */
function checkShell(shell: string): void {
  const p = shell.trim();
  const named = !/[\\/:]/.test(p);
  if (!named && path.resolve(p) !== path.normalize(p)) throw new Error('"shell" is a full path, or the name of a program on PATH');
  if (!findProgram(p)) throw new Error(`"shell": there is no ${named ? `program ${p} on PATH` : `program at ${p}`}`);
}

/** A provider and its model belong together: neither may be left with the other one's. And pure has to start with them. */
function checkModel(ctx: ModeContext, user: PureConfig, changes: PureConfig): void {
  if ("provider" in changes && changes.provider !== user.provider && !("model" in changes))
    throw new Error('another "provider" needs its "model" too, or null for the provider\'s default');
  const next: PureConfig = { ...user, ...changes };
  // What could not be read there is replaced.
  const { unread, ...notes } = user.notes ?? {};
  if (unread?.setting && unread.setting in changes) next.notes = notes;
  const { provider, model, providers } = next;
  if (provider && !isProvider(provider, providers)) throw new Error(`there is no provider ${provider}: setup adds one`);
  if (provider && !model && !defaultModel(provider, providers)) throw new Error(`${provider} has no default model: "model" needs an id`);
  const home = pureHome();
  const env = nextEnv(ctx, home, user);
  const resolved = resolveLegacyCredentials(home, env, next.providers, ctx.shell);
  const userResolved = resolved ? { ...user, providers: resolved } : user;
  const nextResolved = resolved ? { ...next, providers: resolved } : next;
  const at = (config: PureConfig, vars: Env) => problemOf(() => startModel({}, vars, config, anthropicAt(ctx, vars)));
  const { project } = readConfigs(home, ctx.session.agent.executor.cwd);
  // By itself, as another shell or directory has it; and here, unless it did not start here before either.
  const problem =
    at(nextResolved, { ...env, PURE_PROVIDER: undefined, PURE_MODEL: undefined }) ??
    (at(mergeConfigs({ user: userResolved, project }), env) ? undefined : at(mergeConfigs({ user: nextResolved, project }), env));
  // Anthropic is told of its key only once it is used, and `openai-compatible` has no setup.
  const noKey = provider && unusable(provider, { env, providers: resolved })?.lacks === "key";
  if (problem) throw new Error(`pure would not start with these: ${problem}${noKey ? "; save its key first, with setup" : ""}`);
}

/** The requests about the settings. Also while a task runs: they touch the file only. */
export const SETTINGS_REQUESTS: Record<string, RpcRequest> = {
  settings: { run: settingsOf },

  save_settings: {
    run(ctx, msg) {
      saveUserConfig(pureHome(), (saved) => changesOf(ctx, msg, saved));
      return settingsOf(ctx);
    },
  },
};
