// `pure` in a terminal: the start screen, then the TUI (app.ts), or the plain line prompt with --plain or
// TERM=dumb. Both run slash commands and save the session after each task.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_MODELS, fitEffort, hasKey, type CustomProvider } from "@pure-agent/ai";
import { age } from "@pure-agent/tui";
import { runCommand, type CommandOutput } from "../../commands/index.js";
import { approvals, COMPAT_NOTE, remember, switchModel, tilde } from "../../commands/shared.js";
import { parseLine } from "../../commands/parse.js";
import { credentialsFile, KEY_VARS, saveCredential } from "../../config/credentials.js";
import { pureHome } from "../../config/paths.js";
import { readConfig, saveUserConfig, userConfigFile } from "../../config/settings.js";
import type { ModeContext } from "../context.js";
import { describeError } from "../errors.js";
import { printOutput } from "../print.js";
import { c, safe } from "../render.js";
import { runTask } from "../task.js";
import { Interactive, startScheme } from "./app.js";
import { type CardExtras, printBanner } from "./banner.js";

/** How to come back to this conversation, printed on exit. */
function farewell(ctx: ModeContext) {
  if (ctx.opt.session) return console.log(c.gray(`resume with: pure --session ${ctx.opt.session}`));
  const saved = ctx.session.store.list();
  const id = ctx.session.id;
  if (!id || !saved.some((m) => m.id === id)) return;
  console.log(c.gray(`resume with: ${saved[0].id === id ? "pure -c" : `pure --resume ${id}`}`));
}

/** The package version, as `v0.1.0`; empty if package.json can't be read. */
function version(): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL("../../../package.json", import.meta.url), "utf8")) as { version?: string };
    return pkg.version ? `v${pkg.version}` : "";
  } catch {
    return "";
  }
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

export async function runInteractive(ctx: ModeContext): Promise<never> {
  const { opt, env, session, compat, credentials } = ctx;
  const warn = (text: string) => ({ text, tone: "warn" as const });
  const useTui = !opt.plain && env.TERM !== "dumb";
  // No key for any provider and none asked for: the TUI starts with the setup.
  const firstRun = useTui && !credentials && !opt.provider && !opt.model && !env.ARK_API_KEY && !env.VOLCENGINE_API_KEY && !env.OPENAI_API_KEY;
  const anthropicCompat = session.effortOff;
  const header = await printBanner(
    [
      { text: "Pure Code", note: version(), tone: "title" },
      { text: "" },
      // The model without its route (the status line shows the full id), how hard it thinks, and the folder.
      { label: "model", text: session.model.split("/").pop()!, note: anthropicCompat ? "· effort not sent" : `· effort ${session.effort}` },
      (() => {
        const cwd = session.agent.executor.cwd;
        const branch = gitBranch(cwd);
        return { label: "cwd", text: safe(tilde(cwd)), note: branch ? `· ${safe(branch)}` : undefined, elide: "middle" as const };
      })(),
      // Only what needs attention: calls that run unasked, compatible mode, missing credentials. The endpoint
      // and the default permissions are in /status and the status line.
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
  if (useTui) return runTui(ctx, firstRun, header);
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
    if (parsed.kind === "prompt") await runTask(ctx, parsed.text, out);
    else if (parsed.kind === "unknown") {
      const hint = parsed.suggestion ? `did you mean /${parsed.suggestion}?` : "/help lists the commands";
      console.log(`${c.yellow(`unknown command ${safe(parsed.word)}`)} ${c.gray(`— ${hint} · //${safe(parsed.word.slice(1))} sends it as text`)}`);
    } else if (!(await runCommand(ctx, lineOut, parsed.name, parsed.arg))) break;
  }
  ctx.lines.close();
  await ctx.session.end("exit");
  farewell(ctx);
  process.exit(0);
}

/** The interactive session on the TUI (see app.ts). */
async function runTui(ctx: ModeContext, firstRun = false, header?: (columns: number, rows: number) => string[]): Promise<never> {
  const { session, env, opt, config, allowed } = ctx;
  /** Output of the commands the first-run setup runs, printed as the plain prompt would. */
  const quiet: CommandOutput = { print: (...lines) => lines.forEach((l) => console.log(l)), note: () => {} };
  const ui = new Interactive(
    {
      start: (content) => {
        const run = session.stream(content);
        ctx.current = run;
        const save = () => session.save();
        run.result.then(save, save).finally(() => ctx.current === run && (ctx.current = null));
        return run;
      },
      info: () => ({
        model: session.label,
        effort: session.effortOff ? undefined : fitEffort(session.effort, session.modelInfo()?.efforts),
        contextWindow: session.modelInfo()?.contextWindow,
        usage: session.agent.contextUsage(),
      }),
      models: () => session.models(),
      setup: async ({ provider: name, key, save: keep }) => {
        const variable = KEY_VARS[name];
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
        remember(quiet, { provider: name, model: session.model });
        session.forgetModels();
        return [...out, `provider ${name} saved to ${tilde(userConfigFile(pureHome()))}; now pick the default model`];
      },
      saveView: (view) => remember(quiet, view),
      providers: () => ({
        list: [
          { name: "ark", label: "Volcengine Ark", builtin: true, keySet: hasKey("ark", env), ownURL: !!env.ARK_BASE_URL },
          { name: "openai", label: "OpenAI", builtin: true, keySet: hasKey("openai", env), ownURL: !!env.OPENAI_BASE_URL },
          ...Object.keys(session.providers).map((name) => ({
            name,
            label: name,
            builtin: false,
            keySet: hasKey(name, env, session.providers),
            ownURL: true,
          })),
        ],
        credentialsFile: tilde(credentialsFile(pureHome())),
      }),
      configureProvider: async (r) => {
        const home = pureHome();
        const vars: Record<string, string> = {};
        let spec: CustomProvider | undefined;
        if (r.builtin) {
          const [url, key] = r.name === "ark" ? ["ARK_BASE_URL", "ARK_API_KEY"] : ["OPENAI_BASE_URL", "OPENAI_API_KEY"];
          if (r.baseURL) vars[url] = r.baseURL;
          if (r.key) vars[key] = r.key;
        } else {
          const was = session.providers[r.name];
          const keyEnv = was?.keyEnv ?? (r.key ? `${r.name.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY` : undefined);
          spec = {
            api: r.api ?? was?.api ?? "chat",
            baseURL: r.baseURL ?? was?.baseURL ?? "",
            ...(keyEnv ? { keyEnv } : {}),
            ...((r.model ?? was?.model) ? { model: r.model ?? was?.model } : {}),
          };
          if (r.key && keyEnv) vars[keyEnv] = r.key;
          session.providers[r.name] = spec;
        }
        Object.assign(env, vars);
        const lines: string[] = [];
        const what = [r.baseURL || spec ? "endpoint" : "", r.key ? "key" : ""].filter(Boolean).join(" and ") || "settings";
        if (r.save) {
          for (const [name, value] of Object.entries(vars)) saveCredential(home, name, value);
          if (spec) saveUserConfig(home, { providers: { ...readConfig(userConfigFile(home)).providers, [r.name]: spec } });
          lines.push(
            `${r.name}: ${what} saved` +
              (Object.keys(vars).length ? ` · ${Object.keys(vars).join(", ")} in ${tilde(credentialsFile(home))}` : "") +
              (spec ? ` · the provider in ${tilde(userConfigFile(home))}` : ""),
          );
        } else lines.push(`${r.name}: ${what} set for this session only; nothing was written to disk`);
        session.forgetModels();
        const model = spec ? spec.model : DEFAULT_MODELS[r.name as keyof typeof DEFAULT_MODELS];
        if (!model) return { lines: [...lines, "now pick its model"], pick: true };
        if (!switchModel(ctx, quiet, `${r.name}/${model}`, true)) throw new Error(`cannot use ${r.name}`);
        remember(quiet, { provider: r.name, model: session.model });
        return { lines: [...lines, `using ${session.label}; /model picks another`], pick: false };
      },
      efforts: () => (session.effortOff ? undefined : session.modelInfo()?.efforts),
      command: (name, arg, out) => runCommand(ctx, out, name, arg),
      aside: (question, opts) => session.aside(question, opts),
      lastAside: () => session.lastAside,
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
      mode: opt.yes || (allowed.has("write") && allowed.has("exec")) ? "auto" : allowed.has("write") ? "accept-edits" : (config.mode ?? "ask"),
      theme: config.theme,
      thinking: config.thinking,
      toolOutput: config.toolOutput,
      scheme: config.scheme,
      header,
      ...(firstRun ? { firstRun: { home: pureHome() } } : {}),
    },
  );
  ctx.approve = (call, tool, _signal, opts) => ui.gate(tool.permission, call, opts?.ask);
  ctx.askUser = () => "client";
  // Save notices go to the transcript while the TUI is up, and back to stderr once it is gone.
  const toStderr = session.notify;
  session.notify = (text) => ui.notice(text);
  void session.models();
  await ui.start();
  session.notify = toStderr;
  await session.end("exit");
  farewell(ctx);
  process.exit(0);
}
