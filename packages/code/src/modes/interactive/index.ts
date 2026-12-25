// `pure` in a terminal: the start screen, then the TUI (app.ts), or the plain line prompt with --plain or
// TERM=dumb. Both run slash commands and save the session after each task.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  API_NAMES,
  apiOf,
  createProvider,
  DEFAULT_MODELS,
  EFFORT_LEVELS,
  endpointLabel,
  fitEffort,
  hasKey,
  isBuiltin,
  type CustomProvider,
  type CustomProviders,
  type Effort,
  type Env,
} from "@pure-agent/ai";
import { age } from "@pure-agent/tui";
import { runCommand, type CommandOutput } from "../../commands/index.js";
import { approvals, COMPAT_NOTE, remember, switchModel, tilde } from "../../commands/shared.js";
import { parseLine } from "../../commands/parse.js";
import { credentialsFile, KEY_VARS, loadCredentials, saveCredential } from "../../config/credentials.js";
import { tokens } from "../../config/providers.js";
import { apiHost } from "../../config/endpoint.js";
import { pureHome } from "../../config/paths.js";
import { readConfig, saveUserConfig, userConfigFile } from "../../config/settings.js";
import type { ModeContext } from "../context.js";
import { describeError } from "../errors.js";
import { printOutput } from "../print.js";
import { c, safe } from "../render.js";
import { swarmTable } from "../swarm-table.js";
import { runTask } from "../task.js";
import { Interactive, startScheme } from "./app.js";
import { type CardExtras, printBanner } from "./banner.js";
import type { ProviderSetup } from "./provider-form.js";
import { packageVersion } from "../../version.js";

/** How to come back to this conversation, printed on exit. */
function farewell(ctx: ModeContext) {
  if (ctx.opt.session) return console.log(c.gray(`resume with: pure --session ${ctx.opt.session}`));
  const saved = ctx.session.store.list();
  const id = ctx.session.id;
  if (!id || !saved.some((m) => m.id === id)) return;
  console.log(c.gray(`resume with: ${saved[0].id === id ? "pure -c" : `pure --resume ${id}`}`));
}

/** The git branch checked out in `dir` or a folder above it, or a short commit when detached; empty outside git. */
export function gitBranch(dir: string): string {
  for (let d = path.resolve(dir); ; d = path.dirname(d)) {
    try {
      let git = path.join(d, ".git");
      if (fs.statSync(git).isFile())
        git = path.resolve(
          d,
          fs
            .readFileSync(git, "utf8")
            .replace(/^gitdir:\s*/, "")
            .trim(),
        ); // a worktree
      const head = fs.readFileSync(path.join(git, "HEAD"), "utf8").trim();
      return head.startsWith("ref: refs/heads/") ? head.slice(16) : head.slice(0, 7);
    } catch {
      if (path.dirname(d) === d) return "";
    }
  }
}

/** Until a folder has this many sessions, the card suggests how to start; after that, it lists shortcuts. */
const STARTER_SESSIONS = 5;

/**
 * What the start card shows beside the session: this folder's latest sessions, and tips. In a folder used
 * fewer than STARTER_SESSIONS times, how to start (an empty folder: a new app; else: this codebase); after
 * that, the shortcuts.
 */
export function startExtras(sessions: { id: string; title: string; updated: number }[], cwd: string, current?: string): CardExtras {
  const others = sessions.filter((m) => m.id !== current);
  const recent = others
    .filter((m) => m.title.trim())
    .filter((m, i, all) => all.findIndex((x) => x.title.trim() === m.title.trim()) === i) // "你好" three times says nothing
    .slice(0, 3)
    .map((m) => ({ title: safe(m.title), when: age(m.updated) }));
  const resume = recent.length ? [{ key: "/resume", text: "pick up earlier work" }] : [];
  if (others.length < STARTER_SESSIONS) {
    let empty = false;
    try {
      empty = fs.readdirSync(cwd).every((n) => n.startsWith("."));
    } catch {}
    const start = empty ? "Ask Pure Code to start a new app" : "Ask Pure Code to explain this codebase";
    return { tipsTitle: "Getting started", tips: [{ text: start }, { text: "Say which files, and what done looks like" }, ...resume], recent };
  }
  const tips = [
    { key: "/model", text: "switch model" },
    { key: "shift+tab", text: "cycle permissions" },
    ...resume,
    { key: "?", text: "all shortcuts" },
  ];
  return { tipsTitle: "Shortcuts", tips, recent };
}

/** POSIX folders that belong to the system: pure started in one (or under one) is not in a project. */
const POSIX_SYSTEM = ["/bin", "/boot", "/dev", "/etc", "/lib", "/proc", "/sbin", "/sys", "/System"];

/**
 * A path as the executor holds its cwd: symlinks, junctions and 8.3 short names resolved (macOS's /etc is
 * /private/etc, a usr-merged /bin is /usr/bin). A path that does not exist stays as given, made absolute.
 */
function realPath(dir: string): string {
  try {
    return fs.realpathSync.native(dir);
  } catch {
    return path.resolve(dir);
  }
}

/** Windows' own folder: SystemRoot, else windir, in any case (a plain object is not case-insensitive like process.env); empty is unset. */
function windowsFolder(env: Record<string, string | undefined>): string | undefined {
  const vars = Object.entries(env);
  for (const name of ["systemroot", "windir"]) {
    const value = vars.find(([k, v]) => k.toLowerCase() === name && v)?.[1];
    if (value) return value;
  }
  return undefined;
}

/**
 * A folder that is not a project, which the start card warns about: the home folder, a drive or filesystem root,
 * or the system's own folders (Windows' folder, as a terminal run as administrator opens in System32). Tools
 * reach everything under the folder pure starts in, and that is too much here.
 */
export function notAProject(cwd: string, env: Record<string, string | undefined> = process.env, home = os.homedir()): string | undefined {
  const key = (dir: string) => (process.platform === "win32" ? realPath(dir).toLowerCase() : realPath(dir));
  const p = key(cwd);
  const under = (dir: string) => p === key(dir) || p.startsWith(key(dir).replace(/[\\/]+$/, "") + path.sep);
  if (p === key(home)) return "home folder · cd to a project";
  if (p === key(path.parse(p).root)) return "drive root · cd to a project";
  const system = process.platform === "win32" ? [windowsFolder(env)].filter((d) => d !== undefined) : POSIX_SYSTEM;
  if (system.some(under)) return "system folder · cd to a project";
  return undefined;
}

export async function runInteractive(ctx: ModeContext): Promise<never> {
  const { opt, env, session, compat, credentials } = ctx;
  const warn = (text: string) => ({ text, tone: "warn" as const });
  const useTui = !opt.plain && env.TERM !== "dumb";
  // No usable provider and none asked for (with any other key or a saved provider of their own, it is not anthropic):
  // the TUI starts with the setup.
  const firstRun = useTui && session.providerName === "anthropic" && !credentials && !opt.provider && !opt.model;
  /** During the first-run setup nothing is chosen yet: name no model then. Checked as the card and status line are drawn. */
  const unset = () => firstRun && session.providerName === "anthropic" && !env.ANTHROPIC_API_KEY;
  const folder = notAProject(session.agent.executor.cwd, env);
  const header = await printBanner(
    [
      { text: "Pure Code", note: packageVersion() && `v${packageVersion()}`, tone: "title" },
      { text: "" },
      // The model without its route (the status line shows the full id), how hard it thinks, and the folder.
      {
        label: "model",
        get text() {
          return unset() ? "no model yet" : session.model.split("/").pop()!;
        },
        get note() {
          return unset() ? undefined : session.effortOff ? "· effort not sent" : `· effort ${session.effort}`;
        },
      },
      (() => {
        const cwd = session.agent.executor.cwd;
        const branch = gitBranch(cwd);
        return { label: "cwd", text: safe(tilde(cwd)), note: branch ? `· ${safe(branch)}` : undefined, elide: "middle" as const };
      })(),
      // Only what needs attention: a folder that is not a project, calls that run unasked, compatible mode,
      // missing credentials. The endpoint and the default permissions are in /status and the status line.
      ...(folder ? [warn(folder)] : []),
      ...(ctx.allowed.size > 1 ? [warn(approvals(ctx))] : []),
      ...(session.providerName === "anthropic" && compat ? [{ text: COMPAT_NOTE, tone: "muted" as const }] : []),
      ...(session.providerName !== "anthropic" || credentials || firstRun
        ? []
        : [
            warn("no credentials found — to fix, either:"),
            warn("  set ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN)"),
            warn("  or run: ant auth login"),
          ]),
      ...(useTui ? [] : [{ text: "" }, { text: "type / for commands · Ctrl+C interrupts", tone: "muted" as const }]),
    ],
    c,
    useTui ? startExtras(ctx.session.store.list(), session.agent.executor.cwd, session.id ?? undefined) : {},
    useTui,
    startScheme(env.PURE_SCHEME, ctx.config.scheme),
    env.PURE_THEME || ctx.config.theme,
  );
  ctx.interactive = true;
  void session.agent.provider.warm?.(); // connect while the user types: a cold TLS connection can take seconds
  if (!session.file && !session.id && !ctx.opt["no-session"]) session.newSession();
  if (useTui) return runTui(ctx, firstRun, header, unset);
  const out = printOutput(ctx);
  /** Command output on the line prompt: as printed, notes grey or yellow. */
  const lineOut: CommandOutput = {
    print: (...lines) => lines.forEach((l) => console.log(l)),
    note: (text, tone) => console.log(tone === "warning" ? c.yellow(text) : c.gray(text)),
  };
  for (;;) {
    let line: string;
    console.log();
    const input = ctx.lines.get();
    const menu = ctx.lines.menu;
    if (menu) menu.enabled = true;
    try {
      line = (await input.question(c.bold(c.blue("› ")))).trim();
    } catch {
      break;
    } finally {
      if (menu) menu.enabled = false;
    }
    if (!line) continue;
    const parsed = parseLine(line);
    if (parsed.kind === "prompt") {
      await runTask(ctx, parsed.text, out);
      const workers = session.swarm?.summary() ?? [];
      if (workers.length) lineOut.print(...swarmTable(workers));
    } else if (parsed.kind === "unknown") {
      const hint = parsed.suggestion ? `did you mean /${parsed.suggestion}?` : "/help lists the commands";
      console.log(`${c.yellow(`unknown command ${safe(parsed.word)}`)} ${c.gray(`— ${hint} · //${safe(parsed.word.slice(1))} sends it as text`)}`);
    } else if (!(await runCommand(ctx, lineOut, parsed.name, parsed.arg))) break;
  }
  ctx.lines.close();
  await ctx.session.end("exit");
  farewell(ctx);
  process.exit(0);
}

/** Why an endpoint being added gave no model list, and which field to look at. Names no URL. */
export function listProblem(err: unknown): string {
  const status = (err as { status?: number })?.status;
  if (status === 401 || status === 403) return `the endpoint refused the key (${status}); esc goes back to it`;
  if (status === 404) return "no model list at this address (404); esc goes back to check the base URL, or type an id";
  if (status) return `the endpoint could not list its models (HTTP ${status})`;
  return "no usable answer from this address; esc goes back to check the base URL, or type an id";
}

const BUILTIN_KEY_ENVS = new Set<string>(Object.values(KEY_VARS));

/** Environment variable name for a custom provider's key, never colliding (even case-insensitively) with built-in or already-used key variables. */
export function providerKeyEnv(name: string, used: Iterable<string> = []): string {
  const taken = new Set([...BUILTIN_KEY_ENVS, ...Array.from(used, (k) => k.toUpperCase())]);
  const stem = name.toUpperCase().replace(/[^A-Z0-9]/g, "_");
  const trimmed = stem.replace(/_API$/, "");
  const format = (base: string) => `${/^[A-Z]/.test(base) ? base : `PROVIDER_${base}`}_API_KEY`;
  const first = trimmed ? format(trimmed) : format(stem);
  if (!taken.has(first)) return first;
  const full = format(stem);
  if (!taken.has(full)) return full;
  const numberedBase = /^[A-Z]/.test(stem) ? stem : `PROVIDER_${stem}`;
  for (let n = 2; ; n++) {
    const candidate = `${numberedBase}_${n}_API_KEY`;
    if (!taken.has(candidate)) return candidate;
  }
}

/** Switch model and optional effort for the current session only, without writing config.json. */
export function applySessionModel(ctx: Pick<ModeContext, "session">, spec: string, level?: string): string[] {
  const lines: string[] = [];
  const out: CommandOutput = { print: (...l) => void lines.push(...l.join("\n").split("\n")), note: () => {} };
  if (/\s/.test(spec)) {
    out.print(c.red("a model id has no spaces"));
    return lines;
  }
  if (!switchModel(ctx, out, spec)) return lines;
  const { session } = ctx;
  if (level && !session.effortOff && level !== session.effort && EFFORT_LEVELS.includes(level as Effort)) {
    const levels = session.modelInfo()?.efforts;
    const used = session.setEffort(level as Effort);
    if (used !== level && levels) out.print(c.gray(`${session.model} takes ${levels.join(", ")}: using ${used}`));
  }
  lines.push(`using ${session.label} (${session.effort}) for this session only`);
  return lines;
}

// A later save must migrate disk-only peers from the environment before the first temporary edit.
const beforeTemporaryOpenAI = new WeakMap<Env, Env>();
// A peer moved in memory still needs its key copied when its new variable is first saved.
const migratedKeys = new WeakMap<Env, Set<string>>();

type SetupField = "key" | "baseURL" | "spec";
const unsavedFields = new WeakMap<Env, Map<string, Set<SetupField>>>();

/** Track partial saves and report whether model lists may now go to disk. */
function trackProviderEdit(env: Env, r: ProviderSetup): boolean {
  const byProvider = unsavedFields.get(env) ?? new Map<string, Set<SetupField>>();
  const fields = byProvider.get(r.name) ?? new Set<SetupField>();
  const update = (field: SetupField) => (r.save ? fields.delete(field) : fields.add(field));
  if (r.key) update("key");
  if (r.baseURL) update("baseURL");
  if (!r.builtin && r.api) update("spec");
  if (fields.size) {
    byProvider.set(r.name, fields);
    unsavedFields.set(env, byProvider);
  } else byProvider.delete(r.name);
  return r.save && !fields.size;
}

/** Move shared keys before replacing OpenAI's. Session and saved providers can differ. */
function isolateOpenAIKey(home: string, env: Env, providers: CustomProviders, save: boolean, forgetModels?: (name: string, save: boolean) => void) {
  const original = beforeTemporaryOpenAI.get(env) ?? env;
  const configured = readConfig(userConfigFile(home)).providers;
  const saved = save ? configured : undefined;
  const keys = [...Object.values(providers), ...Object.values(configured ?? {})].flatMap((p) => (p.keyEnv ? [p.keyEnv] : []));
  if (!save && original === env) {
    const snapshot: Env = {};
    // Let the environment decide whether different spellings refer to the same key.
    for (const key of [KEY_VARS.openai, ...keys]) {
      if (key.toUpperCase() === KEY_VARS.openai && env[key] !== undefined) snapshot[key] = env[key];
    }
    beforeTemporaryOpenAI.set(env, snapshot);
  }
  const disk: Env = {};
  if (saved) loadCredentials(home, disk, keys);
  const taken = [...keys, ...Object.keys(env), ...Object.keys(disk)];
  const sharedKey = (p?: CustomProvider) => (p?.keyEnv?.toUpperCase() === KEY_VARS.openai ? p.keyEnv : undefined);
  const updated = new Map<string, string>();
  for (const name of Object.keys({ ...saved, ...providers })) {
    const live = sharedKey(providers[name]);
    const stored = sharedKey(saved?.[name]);
    if (!live && !stored) continue;
    const current = providers[name]?.keyEnv;
    const keyEnv = current && migratedKeys.get(env)?.has(current) ? current : providerKeyEnv(name, taken);
    taken.push(keyEnv);
    if (live) {
      const previous = original[live] ?? disk[live];
      if (previous) env[keyEnv] = previous;
      if (!save) {
        const migrated = migratedKeys.get(env) ?? new Set<string>();
        migrated.add(keyEnv);
        migratedKeys.set(env, migrated);
      }
      providers[name] = { ...providers[name], keyEnv };
      if (!save) forgetModels?.(name, false);
    }
    if (saved && stored) {
      const previous = disk[stored] ?? original[stored];
      if (previous) saveCredential(home, keyEnv, previous);
      saved[name] = { ...saved[name], keyEnv };
      updated.set(name, keyEnv);
    }
  }
  if (saved && updated.size) {
    saveUserConfig(home, { providers: saved });
    for (const [name, key] of updated) {
      migratedKeys.get(env)?.delete(key);
      // Saving the shared key does not save a peer's own temporary endpoint.
      if (providers[name]?.keyEnv === key && !unsavedFields.get(env)?.has(name)) forgetModels?.(name, true);
    }
  }
  if (save) beforeTemporaryOpenAI.delete(env);
}

/** Apply a completed /provider form: update env and providers, persist only when `r.save` is true, and activate the provider. */
export function applyProviderSetup(
  r: ProviderSetup,
  deps: {
    home: string;
    env: Env;
    providers: CustomProviders;
    useProvider: (name: string, save: boolean) => { lines: string[]; pick: boolean };
    forgetModels?: (name: string, save: boolean) => void;
  },
): { lines: string[]; pick: boolean } {
  const { home, env, providers, useProvider, forgetModels } = deps;
  const vars: Record<string, string> = {};
  let spec: CustomProvider | undefined;
  const savedProviders = !r.builtin && r.save ? readConfig(userConfigFile(home)).providers : undefined;
  if (r.builtin) {
    if (r.baseURL) vars.OPENAI_BASE_URL = r.baseURL;
    if (r.key) {
      isolateOpenAIKey(home, env, providers, r.save, forgetModels);
      vars.OPENAI_API_KEY = r.key;
    }
  } else {
    // Adding a new endpoint by API format starts fresh so an older provider's keyEnv never leaks to the new host.
    const was = r.api ? undefined : providers[r.name];
    const used = [...Object.entries(providers), ...Object.entries(savedProviders ?? {})]
      .filter(([k]) => r.api || k !== r.name)
      .map(([, p]) => p.keyEnv)
      .filter((k): k is string => !!k);
    // A saved provider may deliberately share a variable. Replacing its key must leave the other users alone.
    const current = was?.keyEnv?.toUpperCase();
    const shared = current && (BUILTIN_KEY_ENVS.has(current) || used.some((k) => k.toUpperCase() === current));
    const keyEnv = r.key && (!current || shared) ? providerKeyEnv(r.name, [...used, ...Object.keys(env)]) : was?.keyEnv;
    spec = {
      api: r.api ?? was?.api ?? "chat",
      baseURL: r.baseURL ?? was?.baseURL ?? "",
      ...(keyEnv ? { keyEnv } : {}),
      ...((r.model ?? was?.model) ? { model: r.model ?? was?.model } : {}),
    };
    if (r.key && keyEnv) {
      vars[keyEnv] = r.key;
      // A later endpoint save must never copy a temporary replacement key.
      if (!r.save) migratedKeys.get(env)?.delete(keyEnv);
    } else if (r.save && keyEnv && migratedKeys.get(env)?.has(keyEnv) && env[keyEnv]) {
      vars[keyEnv] = env[keyEnv];
    }
    providers[r.name] = spec;
  }
  Object.assign(env, vars);
  const lines: string[] = [];
  const what = [r.baseURL || spec ? "endpoint" : "", r.key ? "key" : ""].filter(Boolean).join(" and ") || "settings";
  if (r.save) {
    for (const [name, value] of Object.entries(vars)) {
      saveCredential(home, name, value);
      migratedKeys.get(env)?.delete(name);
    }
    if (spec) saveUserConfig(home, { providers: { ...savedProviders, [r.name]: spec } });
    lines.push(`${r.name}: ${what} saved`);
    if (Object.keys(vars).length) lines.push(`${Object.keys(vars).join(", ")} in ${tilde(credentialsFile(home))}`);
    if (spec) lines.push(`the provider in ${tilde(userConfigFile(home))}`);
  } else lines.push(`${r.name}: ${what} set for this session only; nothing was written to disk`);
  const cache = trackProviderEdit(env, r);
  forgetModels?.(r.name, cache);
  const used = useProvider(r.name, r.save);
  return { lines: [...lines, ...used.lines], pick: used.pick };
}

/** The interactive session on the TUI (see app.ts). */
async function runTui(ctx: ModeContext, firstRun = false, header?: (columns: number, rows: number) => string[], unset = () => false): Promise<never> {
  const { session, env, opt, config, allowed } = ctx;
  /** Output of the commands the first-run setup runs, printed as the plain prompt would. */
  const quiet: CommandOutput = { print: (...lines) => lines.forEach((l) => console.log(l)), note: () => {} };
  /** Switch to a provider's default model (and save the choice when `save` is true); without one, the model is still to be picked. */
  const useProvider = (name: string, save = true) => {
    const model = session.providers[name] ? session.providers[name].model : DEFAULT_MODELS[name as keyof typeof DEFAULT_MODELS];
    if (!model) {
      // Refresh the active client before listing models when its key or endpoint just changed.
      if (name === session.providerName) session.switchModel(session.label, true);
      return { lines: [`${name}: now pick its model`], pick: true };
    }
    if (!switchModel(ctx, quiet, `${name}/${model}`, true)) throw new Error(`cannot use ${name}`);
    if (save) remember(quiet, { provider: name, model: session.model });
    return { lines: [`using ${session.label}; /model picks another`], pick: false };
  };
  const ui = new Interactive(
    {
      start: (content) => {
        const run = session.stream(content);
        ctx.current = run;
        const save = () => {
          session.save();
          // Under the task's footer, once the UI has drawn its end.
          const done = session.swarm?.summary() ?? [];
          if (done.length) setImmediate(() => ui.inform(swarmTable(done)));
        };
        run.result.then(save, save).finally(() => ctx.current === run && (ctx.current = null));
        return run;
      },
      info: () => ({
        model: unset() ? "no model yet" : session.label,
        effort: session.effortOff || unset() ? undefined : fitEffort(session.effort, session.modelInfo()?.efforts),
        contextWindow: session.modelInfo()?.contextWindow,
        usage: session.agent.contextUsage(),
      }),
      // Each provider's heading says which API format it speaks, and a built-in one's where its requests go.
      models: async () =>
        (await session.models()).map((m) => {
          const where = isBuiltin(m.provider) ? (endpointLabel(m.provider, env) ?? apiHost(env)) : undefined;
          return { ...m, group: [m.provider, API_NAMES[apiOf(m.provider, session.providers)], where].filter(Boolean).join(" · ") };
        }),
      setup: async ({ provider: name, key, save: keep }) => {
        const variable = KEY_VARS[name];
        if (name === "openai") isolateOpenAIKey(pureHome(), env, session.providers, keep, (peer, save) => session.forgetModels(peer, save));
        env[variable] = key;
        const out = [];
        if (keep) {
          const file = saveCredential(pureHome(), variable, key);
          out.push(
            `saved ${variable} to ${tilde(file)}` +
              (process.platform === "win32" ? " (in your user profile)" : " with permissions 0600, so only you can read it"),
          );
        } else out.push(`${variable} is set for this session only; nothing was written to disk`);
        if (!switchModel(ctx, quiet, `${name}/${DEFAULT_MODELS[name]}`, true)) throw new Error(`cannot use ${variable}`);
        if (keep) remember(quiet, { provider: name, model: session.model });
        session.forgetModels(name, trackProviderEdit(env, { name, builtin: true, key, save: keep }));
        return [
          ...out,
          keep
            ? `provider ${name} saved to ${tilde(userConfigFile(pureHome()))}; now pick the default model`
            : `using ${session.label}; now pick a model`,
        ];
      },
      saveView: (view) => {
        if (!session.hasTemporaryProvider) remember(quiet, view);
      },
      providers: () => ({
        list: [
          ...Object.keys(session.providers).map((name) => ({
            name,
            api: apiOf(name, session.providers),
            builtin: false,
            keySet: hasKey(name, env, session.providers),
            ownURL: true,
          })),
          // The one OPENAI_API_KEY makes; without the key there is nothing to list.
          ...(hasKey("openai", env)
            ? [
                {
                  name: "openai",
                  api: apiOf("openai"),
                  where: endpointLabel("openai", env),
                  builtin: true,
                  keySet: true,
                  ownURL: !!env.OPENAI_BASE_URL,
                },
              ]
            : []),
        ],
        credentialsFile: tilde(credentialsFile(pureHome())),
      }),
      configureProvider: async (r) =>
        applyProviderSetup(r, {
          home: pureHome(),
          env,
          providers: session.providers,
          useProvider,
          forgetModels: (name, save) => session.forgetModels(name, save),
        }),
      useProvider: async (name) => useProvider(name, !session.hasTemporaryProvider),
      setSessionModel: async (spec, level) => applySessionModel(ctx, spec, level),
      endpointModels: async ({ name, api, baseURL, key }, signal) => {
        try {
          const spec: CustomProvider = { api, baseURL, ...(key ? { keyEnv: "KEY" } : {}) };
          const provider = createProvider(name, { KEY: key }, { [name]: spec })!;
          const models = (await provider.listModels?.(AbortSignal.any([signal, AbortSignal.timeout(15_000)]))) ?? [];
          return { models: models.map((m) => ({ ...m, provider: name, group: `${name} · ${API_NAMES[api]}` })) };
        } catch (err) {
          return { models: [], problem: listProblem(err) };
        }
      },
      efforts: () => (session.effortOff ? undefined : session.modelInfo()?.efforts),
      command: (name, arg, out) => runCommand(ctx, out, name, arg),
      aside: (question, opts) => session.aside(question, opts),
      lastAside: () => session.lastAside,
      startSwarm: () => void session.startSwarm(),
      swarm: () => {
        const { swarm } = session;
        if (!swarm) return undefined;
        const workers = swarm
          .list()
          .filter((x) => x.state === "working")
          .map((x) => {
            const used = x.usage.inputTokens + x.usage.cacheWriteTokens + x.usage.outputTokens;
            return { name: x.name, doing: `${safe(x.doing ?? "thinking")} · ${x.turns} turn${x.turns === 1 ? "" : "s"} · ${tokens(used)} tokens` };
          });
        return { workers, waiting: swarm.awaited.length > 0 };
      },
      sessions: () => ({
        list: session.store.list().map((m) => ({ id: m.id, updated: m.updated, firstPrompt: m.title, turns: m.turns, model: m.model })),
        current: session.id ?? undefined,
      }),
      replay: () => session.replay(),
      describeError: (err) => describeError(ctx, err),
    },
    {
      cwd: session.agent.executor.cwd,
      shell: session.agent.executor.shell,
      read: (file) => {
        try {
          const p = path.resolve(session.agent.executor.cwd, file);
          const rel = path.relative(session.agent.executor.cwd, p);
          if (rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
          return fs.statSync(p).size < 2_000_000 ? fs.readFileSync(p, "utf8") : undefined;
        } catch {
          return undefined;
        }
      },
      historyFile: path.join(env.PURE_HOME || path.join(os.homedir(), ".pure"), "history.jsonl"),
      mode: opt.yolo
        ? "yolo"
        : opt.yes || (allowed.has("write") && allowed.has("exec"))
          ? "auto"
          : allowed.has("write")
            ? "accept-edits"
            : (config.mode ?? "ask"),
      yolo: opt.yolo,
      onMode: (m) => {
        ctx.bypass.on = m === "yolo";
      },
      theme: config.theme,
      thinking: config.thinking,
      toolOutput: config.toolOutput,
      scheme: config.scheme,
      header,
      ...(firstRun ? { firstRun: { home: pureHome() } } : {}),
    },
  );
  ctx.approve = (call, tool, _signal, opts) => ui.gate(tool.permission, call, opts?.ask);
  ctx.swarmNote = (text) => ui.inform([safe(text)]);
  ctx.askUser = () => "client";
  // Save notices go to the transcript while the TUI is up, and back to stderr once it is gone.
  const toStderr = session.notify;
  session.notify = (text) => ui.notice(text);
  void session.models();
  await ui.start();
  session.notify = toStderr;
  // Quit in the middle of a task: it was interrupted, and is saved when it ends. Not for ever: a tool may ignore it.
  const ending = ctx.current?.result.catch(() => {});
  if (ending) await Promise.race([ending, new Promise((r) => setTimeout(r, 15_000))]);
  await session.end("exit");
  farewell(ctx);
  process.exit(0);
}
