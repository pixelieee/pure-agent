#!/usr/bin/env node
// pure — the Pure Agent command line.
//   pure                     interactive
//   pure "task"              one task, human-readable
//   pure --json "task"       one task, events as NDJSON (task may also come on stdin)
//   pure --rpc               long-lived stdio JSON-lines protocol for IDEs and harnesses
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import {
  anthropicFailure,
  createProvider,
  DEFAULT_MODELS,
  EFFORT_LEVELS,
  endpointLabel,
  fitEffort,
  ProviderError,
  PROVIDERS,
  resolveModel,
  useEnvProxy,
  type Effort,
  type Provider,
  type ProviderName,
} from "@pure-agent/ai";
import { fromJSONL, LocalExecutor, type CanUseTool, type LogEvent, type Run, type StopReason, type Tool } from "@pure-agent/core";
import { HELP, parseAllow, parseArgs, parseMaxTurns, parsePassEnv, parseTools } from "./cli/args.js";
import { printBanner, printPortrait } from "./modes/interactive/banner.js";
import { commandHelp, complete, parseLine } from "./commands/parse.js";
import { apiHost, baseURL, compatNotice, compatReason, credentialSource, suggestCompat } from "./config/endpoint.js";
import { attachMenu, type Menu } from "./modes/interactive/menu.js";
import { modelLines, selectProvider } from "./config/providers.js";
import { Interactive } from "./modes/interactive/app.js";
import { pureHome } from "./config/paths.js";
import { AgentSession } from "./session/agent-session.js";
import { SessionStore } from "./session/store.js";
import { age } from "@pure-agent/tui";
import { loadConfig, saveUserConfig, userConfigFile } from "./config/settings.js";
import { KEY_VARS, loadCredentials, saveCredential } from "./config/credentials.js";
import { c, PrettyRenderer, previewCall, safe } from "./modes/render.js";

const EFFORTS = EFFORT_LEVELS;

function fail(msg: string): never {
  process.stderr.write(`pure: ${msg}\n`);
  process.exit(2);
}

const { opt, positionals } = (() => {
  try {
    return parseArgs();
  } catch (err) {
    fail((err as Error).message);
  }
})();

if (opt.help) {
  console.log(HELP);
  process.exit(0);
}
if (opt.banner) await printPortrait().then(() => process.exit(0));

// ---------- configuration ----------

const mode: "rpc" | "json" | "pretty" = opt.rpc ? "rpc" : opt.json ? "json" : "pretty";
// Settings files (~/.pure/config.json, then .pure/config.json here) fill in what flags and environment leave open.
// Keys saved by the first-run setup (only when the user chose to); the environment wins.
loadCredentials(pureHome(), process.env);
const config = loadConfig(pureHome(), path.resolve(opt.cwd ?? "."), (msg) => process.stderr.write(`pure: ${msg}\n`));
const effort = (opt.effort ?? (process.env.PURE_EFFORT || config.effort) ?? "high") as Effort;
if (!EFFORTS.includes(effort)) fail(`${opt.effort ? "--effort" : process.env.PURE_EFFORT ? "PURE_EFFORT" : "effort in the config file"} must be one of ${EFFORTS.join(", ")} (got "${effort}")`);
/** The value, or exit with its error. */
const check = <T>(f: () => T): T => {
  try {
    return f();
  } catch (err) {
    fail((err as Error).message);
  }
};
const maxTurns = check(() => parseMaxTurns(opt["max-turns"]));
const tools: Tool[] = check(() => parseTools(opt.tools));
const allowed = check(() => parseAllow(opt.yes, opt.allow));

let system = opt.system;
if (system?.startsWith("@")) {
  try {
    system = fs.readFileSync(system.slice(1), "utf8");
  } catch {
    fail(`cannot read ${system.slice(1)}`);
  }
}

let log: LogEvent[] | undefined;
if (opt.session && fs.existsSync(opt.session)) {
  try {
    log = fromJSONL(fs.readFileSync(opt.session, "utf8"));
  } catch {
    fail(`${opt.session} is not a valid session log`);
  }
}

// Interactive sessions are saved under ~/.pure/sessions/<project>/ unless --session names a file.
const store = new SessionStore(pureHome(), path.resolve(opt.cwd ?? "."));
/** A saved session to continue (-c, --resume), drawn once by the TUI. */
let resumed: { id: string; created: number } | undefined;
if (!opt.session && (opt.continue || opt.resume)) {
  const meta = opt.resume ? store.find(opt.resume) : store.list()[0];
  if (!meta) fail(opt.resume ? `no saved session "${opt.resume}" for this directory (pure -c continues the latest)` : "no saved session for this directory yet");
  try {
    log = store.load(meta.id);
  } catch {
    fail(`session ${meta.id} cannot be read`);
  }
  resumed = { id: meta.id, created: meta.created };
}

const env = process.env;
useEnvProxy(); // HTTPS_PROXY etc., where Node supports it
/** Where Anthropic credentials come from (see endpoint.ts); checked once at startup. */
const credentials = await credentialSource();
let providerName: ProviderName;
let provider: Provider | undefined;
let model: string;
let providerWhy: string;
try {
  // The config's provider and model rank below PURE_PROVIDER and PURE_MODEL, and count only while the
  // provider's key is there (a key given for one session in the setup is gone next time).
  const keyed = (p?: string) => (p === "ark" ? !!(env.ARK_API_KEY || env.VOLCENGINE_API_KEY) : p === "openai" || p === "openai-compatible" ? !!env.OPENAI_API_KEY : true);
  if (!keyed(config.provider)) delete config.provider, delete config.model;
  const saved = { PURE_PROVIDER: config.provider, PURE_MODEL: config.model && (config.provider ? `${config.provider}/${config.model}` : config.model) };
  const sel = selectProvider({ provider: opt.provider, model: opt.model }, { ...env, PURE_PROVIDER: env.PURE_PROVIDER || saved.PURE_PROVIDER, PURE_MODEL: env.PURE_MODEL || saved.PURE_MODEL }, credentials !== null);
  if (!sel.model) fail(`the ${sel.provider} provider needs a model: -m <id>`);
  [providerName, providerWhy] = [sel.provider, sel.why];
  model = sel.provider === "anthropic" ? resolveModel(sel.model) : sel.model;
  provider = createProvider(sel.provider, env);
} catch (err) {
  fail((err as Error).message);
}
// Compatible mode is an Anthropic-protocol setting: other providers ignore it.
const compatWhy = providerName === "anthropic" ? compatReason({ compat: opt.compat, noCompat: opt["no-compat"] }) : null;
const compat = compatReason({ compat: opt.compat, noCompat: opt["no-compat"] }) !== null;
// Said once on stderr in every mode, so a run with a weaker request is never silent.
if (compatWhy) process.stderr.write(compatNotice(compatWhy) + "\n");

const interactiveTTY = mode === "pretty" && process.stdin.isTTY === true && process.stdout.isTTY === true;
/** The TUI, for an interactive session in a terminal that can draw it. */
let tui: Interactive | null = null;

// ---------- terminal I/O ----------

let rl: readline.Interface | null = null;
let menu: Menu | null = null;
let current: Run | null = null;
const renderer = new PrettyRenderer("agent");

function onInterrupt() {
  if (current) current.send({ type: "interrupt" });
  else {
    menu?.hide();
    process.exit(130);
  }
}
process.on("SIGINT", onInterrupt);

function getRl(): readline.Interface {
  if (!rl) {
    // The live menu needs a terminal that understands cursor moves; otherwise Tab lists the commands.
    const live = process.stdin.isTTY === true && process.stdout.isTTY === true && process.env.TERM !== "dumb";
    rl = readline.createInterface({ input: process.stdin, output: process.stdout, completer: (line: string) => complete(line, live) });
    rl.on("SIGINT", onInterrupt);
    if (live) menu = attachMenu(rl, { input: process.stdin, output: process.stdout }, { name: c.cyan, desc: c.gray });
  }
  return rl;
}

/** RPC: approval requests still waiting for an answer, and whether the client closed its input. */
const pendingApprovals = new Set<string>();
let inputClosed = false;

const canUseTool: CanUseTool = async (call, tool, signal) => {
  if (allowed.has(tool.permission)) return true;
  if (tui) return tui.gate(tool.permission, call);
  if (mode === "rpc") {
    if (!inputClosed) return "ask";
    // Nobody can approve any more: deny, and end the run instead of letting the model retry.
    current?.send({ type: "interrupt" });
    return false;
  }
  if (!interactiveTTY) return false;
  renderer.newline();
  console.log(previewCall(call));
  const answer = (await getRl().question(c.yellow("  Allow? [y/N/a=always] "), { signal })).trim().toLowerCase();
  if (answer === "a" || answer === "always") {
    allowed.add(tool.permission);
    return true;
  }
  return answer === "y" || answer === "yes";
};

// ---------- agent ----------

// Commands don't inherit variables that look like secrets (see LocalExecutor), except these.
const passEnv = check(() => parsePassEnv(opt["pass-env"], process.env));

let session: AgentSession;
try {
  const executor = passEnv.length ? new LocalExecutor(opt.cwd ?? process.cwd(), { passSecrets: passEnv }) : undefined;
  session = new AgentSession({
    agent: { system, tools, cwd: opt.cwd, ...(executor ? { executor } : {}), maxTurns, canUseTool, showThinking: !opt["no-thinking"] },
    provider: providerName,
    api: provider,
    providerWhy,
    model,
    effort,
    compat,
    env,
    store,
    file: opt.session,
    resume: log && { log, ...resumed, draw: !!resumed },
  });
} catch (err) {
  fail(err instanceof Error && "code" in err && err.code === "ENOENT" ? `no such directory: ${opt.cwd}` : String(err));
}

const emit = (obj: object) => process.stdout.write(JSON.stringify(obj) + "\n");

const FIX_CREDENTIALS = "set ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN), or run `ant auth login`";

/** True once the interactive prompt is up: hints may then name slash commands. */
let interactive = false;
/** A 400 that means the conversation outgrew the model, in the words of OpenAI, Ark's models and Anthropic. */
const TOO_LONG = /context_length_exceeded|context (window|length)|maximum context|prompt is too long|input (is )?too long/i;

function describeError(err: unknown): string {
  const status = (err as { status?: number })?.status;
  if (status === 400 && TOO_LONG.test((err as Error).message))
    return `the conversation no longer fits ${session.model}'s context window${interactive ? " — /reset starts over" : ""} (${(err as Error).message})`;
  if (err instanceof ProviderError) {
    const key = err.provider === "ark" ? "ARK_API_KEY" : "OPENAI_API_KEY";
    if (err.status === 401 || err.status === 403) return `${err.message} — check ${key}`;
    if (err.status === 404 && /model/i.test(err.message) && interactive) return `${err.message} — /model lists the models`;
    return err.message;
  }
  // Name the host, so a wrong ANTHROPIC_BASE_URL is obvious.
  const host = apiHost();
  const kind = anthropicFailure(err);
  const { message } = err as Error;
  if (kind === "authentication") {
    const fix = credentials === "ant profile" ? "the `ant auth login` profile was rejected; run `ant auth login` again" : credentials ? `check ${credentials}` : FIX_CREDENTIALS;
    return `authentication failed at ${host} — ${fix}`;
  }
  if (kind === "connection") return `cannot reach ${host} (${message}) — check ANTHROPIC_BASE_URL and the network`;
  if (kind === "rate_limit") return "rate limited — try again shortly";
  // Another endpoint rejecting a field it doesn't know: the full request was sent.
  if (kind === "bad_request" && suggestCompat(status, message, compat))
    return `API error 400 from ${host}: ${message} — this endpoint may not accept Anthropic-only fields; try --compat (or PURE_COMPAT=1)`;
  if (kind === "bad_request" || kind === "api") return `API error ${status ?? ""} from ${host}: ${message}`;
  if (kind === "no_credentials") return `no credentials for ${host} — ${FIX_CREDENTIALS}`;
  return err instanceof Error ? err.message : String(err);
}

/** How to come back to this conversation, printed on exit. */
function farewell() {
  if (opt.session) return console.log(c.gray(`resume with: pure --session ${opt.session}`));
  const saved = store.list();
  const id = session.id;
  if (!id || !saved.some((m) => m.id === id)) return;
  console.log(c.gray(`resume with: ${saved[0].id === id ? "pure -c" : `pure --resume ${id}`}`));
}

/** /resume: list this directory's sessions, or load one into the agent. */
function resume(arg: string) {
  if (opt.session) return console.log(c.gray("this session is kept in its --session file"));
  const all = store.list();
  if (!arg) {
    if (!all.length) return console.log(c.gray("no saved sessions for this directory yet"));
    all.slice(0, 15).forEach((m, i) =>
      console.log(`${String(i + 1).padStart(2)}. ${c.gray(age(m.updated).padEnd(9))} ${safe(m.title) || c.gray("(empty)")} ${c.gray(`· ${m.turns} task${m.turns === 1 ? "" : "s"} · ${safe(m.model)}`)}`),
    );
    return console.log(c.gray("/resume <n> continues one; pure -c continues the latest"));
  }
  const meta = store.find(arg);
  if (!meta) return console.log(c.red(`no saved session "${safe(arg)}" (/resume lists them)`));
  try {
    session.resume(meta);
  } catch {
    return console.log(c.red(`session ${meta.id} cannot be read`));
  }
  console.log(c.gray(`resumed: ${safe(meta.title)} · ${meta.turns} task${meta.turns === 1 ? "" : "s"}`));
}

/** Run one task. Returns how it stopped, or "error". */
async function runTask(task: string): Promise<StopReason | "error"> {
  current = session.stream(task);
  try {
    for await (const env of current) {
      if (mode === "pretty") renderer.render(env);
      else emit(env);
      if (env.event.type === "approval_request") pendingApprovals.add(env.event.id);
    }
    return (await current.result).stopReason;
  } catch (err) {
    if (mode === "pretty") {
      renderer.newline();
      console.log(c.red(`error: ${safe(describeError(err))}`));
    } else emit({ type: "error", message: describeError(err) });
    return "error";
  } finally {
    current = null;
    session.save();
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}

/**
 * stdio protocol. In (one JSON object per line):
 *   {"type":"prompt","content":"..."}   start a task (while busy: same as steer)
 *   {"type":"steer","content":"..."}    add a message at the next turn boundary
 *   {"type":"approve","id":"toolu_…","allow":true}
 *   {"type":"interrupt"}  {"type":"reset"}
 * Out: {"type":"ready",...}, then envelopes {"seq","agent","time","event"}, and {"type":"error","message"}.
 */
async function rpc() {
  emit({ type: "ready", provider: session.providerName, model: session.model, cwd: session.agent.executor.cwd, tools: session.agent.tools.map((t) => t.name) });
  const lines = readline.createInterface({ input: process.stdin, terminal: false });
  let running: Promise<unknown> | null = null;
  for await (const line of lines) {
    if (!line.trim()) continue;
    let msg: { type?: unknown; content?: unknown; id?: unknown; allow?: unknown; reason?: unknown };
    try {
      msg = JSON.parse(line);
    } catch {
      emit({ type: "error", message: "invalid JSON" });
      continue;
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      emit({ type: "error", message: "expected a JSON object" });
      continue;
    }
    if (msg.type === "prompt" || msg.type === "steer") {
      if (typeof msg.content !== "string" || !msg.content.trim()) {
        emit({ type: "error", message: `${msg.type} needs a non-empty string "content"` });
        continue;
      }
      const content = msg.content;
      if (current) current.send({ type: "steer", content });
      else if (msg.type === "prompt") running = runTask(content).finally(() => (running = null));
      else emit({ type: "error", message: "nothing is running" });
    } else if (msg.type === "approve") {
      if (typeof msg.id !== "string") emit({ type: "error", message: 'approve needs a string "id"' });
      else if (!current) emit({ type: "error", message: "nothing is running" });
      // Build the input field by field: only a literal true approves.
      else {
        pendingApprovals.delete(msg.id);
        current.send({ type: "approve", id: msg.id, allow: msg.allow === true, ...(typeof msg.reason === "string" ? { reason: msg.reason } : {}) });
      }
    } else if (msg.type === "interrupt") {
      if (current) current.send({ type: "interrupt" });
      else emit({ type: "error", message: "nothing is running" });
    } else if (msg.type === "reset") {
      if (current) emit({ type: "error", message: "busy" });
      else {
        session.agent.reset();
        session.save();
      }
    } else {
      emit({ type: "error", message: `unknown type: ${String(msg.type)}` });
    }
  }
  // Input closed. Approvals can no longer come: deny the pending ones and any later ones, so the
  // run finishes on its own (work that needs no approval still completes) and the session is saved.
  inputClosed = true;
  for (const id of pendingApprovals) current?.send({ type: "approve", id, allow: false, reason: "The client closed its input." });
  pendingApprovals.clear();
  await running;
  process.exit(0);
}

// ---------- slash commands ----------

const approvals = () => {
  const auto = [...allowed].filter((p) => p !== "read");
  return auto.length ? `auto-approving ${auto.join(", ")}` : "writes and commands ask first";
};

const COMPAT_NOTE = "compatible mode: no thinking, effort or caching";

/** /model with no id: the models the provider lists, grouped by family, with context window and efforts. */
async function listModels(): Promise<void> {
  try {
    const models = await session.agent.provider.listModels?.(AbortSignal.timeout(30_000));
    if (!models?.length) return void console.log(c.gray(`${session.providerName} lists no models; /model <id> switches`));
    for (const line of modelLines(models, session.model)) console.log(/^[ *]/.test(line) ? line : c.bold(line));
    console.log(c.gray(`/model <id> switches; /model <provider>/<id> switches provider too (${PROVIDERS.join(", ")})`));
  } catch (err) {
    console.log(c.red(`cannot list models: ${safe(describeError(err))}`));
  }
}

/** A path under the home directory as `~/…`. */
const tilde = (p: string) => (p.startsWith(os.homedir() + path.sep) ? "~" + p.slice(os.homedir().length) : p);

/** A model or effort chosen in the session becomes the default in the user's config file. */
function remember(patch: { provider?: string; model?: string; effort?: string }): void {
  try {
    saveUserConfig(pureHome(), patch);
  } catch (err) {
    console.log(c.yellow(`cannot save ${userConfigFile(pureHome())}: ${(err as Error).message}`));
  }
}

/** /model <id> or <provider>/<id>: the same conversation, from the next task. False when it failed. */
function switchModel(arg: string, fresh = false): boolean {
  try {
    session.switchModel(arg, fresh);
    return true;
  } catch (err) {
    console.log(c.red((err as Error).message));
    return false;
  }
}

/** Run a slash command. Returns false to quit. */
async function command(name: string, arg: string): Promise<boolean> {
  const row = (label: string, value: string) => console.log(`${c.gray(label.padEnd(12))}${value}`);
  switch (name) {
    case "exit":
    case "quit":
      return false;
    case "help":
      console.log(`${commandHelp()}\n\n${c.gray("//text sends /text to the model; paths like /src/app.ts go as typed. pure --help lists the options.")}`);
      break;
    case "resume":
      resume(arg);
      break;
    case "reset":
    case "clear":
      session.reset();
      console.log(c.gray("conversation cleared"));
      break;
    case "model":
      if (/\s/.test(arg)) console.log(c.red("a model id has no spaces"));
      else if (arg) switchModel(arg) && remember({ provider: session.providerName, model: session.model });
      else await listModels();
      row("model", session.label + (arg ? c.gray(" (from the next task)") : ""));
      break;
    case "effort":
      if (arg && !EFFORTS.includes(arg as Effort)) console.log(c.red(`effort is one of ${EFFORTS.join(", ")}`));
      else if (arg) {
        // A level the model doesn't take becomes the nearest one it does (the highest below, else the lowest).
        const levels = session.modelInfo()?.efforts;
        const effort = session.setEffort(arg as Effort);
        if (effort !== arg) console.log(c.gray(`${session.model} takes ${levels!.join(", ")}: using ${effort}`));
        remember({ effort });
      }
      row("effort", session.effort + (session.effortOff ? c.gray(" (not sent in compatible mode)") : ""));
      break;
    case "thinking":
      console.log(c.gray(opt["no-thinking"] ? "thinking is off (--no-thinking)" : "thinking streams here as it happens; --no-thinking turns it off"));
      break;
    case "tools":
      if (!session.agent.tools.length) console.log(c.gray("no tools"));
      for (const t of session.agent.tools) row(t.name, `${c.gray(t.permission.padEnd(6))} ${t.description.split("\n")[0].slice(0, 80)}`);
      break;
    case "status":
      row("provider", `${session.providerName} ${c.gray(`(${session.providerWhy})`)}`);
      row("model", session.model);
      row("effort", session.effort + (compat ? c.gray(" (not sent in compatible mode)") : ""));
      row("cwd", session.agent.executor.cwd);
      row("tools", session.agent.tools.map((t) => t.name).join(", ") || "none");
      row("approvals", approvals());
      if (session.providerName === "anthropic") {
        if (baseURL()) row("base URL", safe(baseURL()!));
        row("request", compat ? COMPAT_NOTE : "full: thinking, effort and caching");
        row("credentials", credentials ? "yes" : "no");
      } else row("endpoint", endpointLabel(session.providerName, env)!);
      break;
  }
  return true;
}

async function main() {
  if (mode === "rpc") return rpc();

  let task = positionals.join(" ").trim();
  if (!task && !process.stdin.isTTY) task = await readStdin();
  if (task) {
    const stop = await runTask(task);
    rl?.close();
    process.exit(stop === "end_turn" ? 0 : stop === "interrupted" ? 130 : 1);
  }
  if (mode === "json") fail("--json needs a task (as an argument or on stdin)");

  const warn = (text: string) => ({ text, tone: "warn" as const });
  const useTui = !opt.plain && env.TERM !== "dumb";
  // No key for any provider and none asked for: the TUI starts with the setup.
  const firstRun = useTui && !credentials && !opt.provider && !opt.model && !env.ARK_API_KEY && !env.VOLCENGINE_API_KEY && !env.OPENAI_API_KEY;
  const anthropicCompat = session.effortOff;
  await printBanner(
    [
      { text: "Pure Agent", note: "· the real pure agent", tone: "title" },
      { text: "" },
      { label: "model", text: session.model, note: `· ${session.providerName} · ${anthropicCompat ? "effort not sent" : `effort ${session.effort}`}` },
      { label: "cwd", text: safe(session.agent.executor.cwd), elide: "middle" },
      { label: "tools", text: session.agent.tools.map((t) => t.name).join(", ") || "none" },
      { text: approvals(), tone: allowed.size > 1 ? "warn" : "muted" },
      ...(session.providerName !== "anthropic"
        ? [{ label: "api", text: endpointLabel(session.providerName, env)! }]
        : [
            ...(baseURL() ? [{ label: "api", text: safe(baseURL()!) }] : []),
            ...(compat ? [{ text: COMPAT_NOTE, tone: "muted" as const }] : []),
            ...(credentials || firstRun ? [] : [warn("no credentials found — to fix, either:"), warn("  set ANTHROPIC_API_KEY (or ANTHROPIC_AUTH_TOKEN)"), warn("  or run: ant auth login")]),
          ]),
      ...(useTui ? [] : [{ text: "" }, { text: "type / for commands · Ctrl+C interrupts", tone: "muted" as const }]),
    ],
    c,
  );
  interactive = true;
  void session.agent.provider.warm?.(); // connect while the user types: a cold TLS connection can take seconds
  if (!session.file && !session.id) session.newSession();
  if (useTui) return runTui(firstRun);
  for (;;) {
    let line: string;
    console.log();
    const input = getRl();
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
    if (parsed.kind === "prompt") await runTask(parsed.text);
    else if (parsed.kind === "unknown") {
      const hint = parsed.suggestion ? `did you mean /${parsed.suggestion}?` : "/help lists the commands";
      console.log(`${c.yellow(`unknown command ${safe(parsed.word)}`)} ${c.gray(`— ${hint} · //${safe(parsed.word.slice(1))} sends it as text`)}`);
    } else if (!(await command(parsed.name, parsed.arg))) break;
  }
  rl?.close();
  farewell();
  process.exit(0);
}

main();

/** The interactive session on the TUI (see interactive.ts). */
async function runTui(firstRun = false): Promise<void> {
  const ui = new Interactive(
    {
      start: (content) => {
        const run = session.stream(content);
        current = run;
        const save = () => session.save();
        run.result.then(save, save).finally(() => current === run && (current = null));
        return run;
      },
      info: () => ({
        model: session.label,
        effort: session.effortOff ? undefined : fitEffort(session.effort, session.modelInfo()?.efforts),
        contextWindow: session.modelInfo()?.contextWindow,
      }),
      models: () => session.models(),
      setup: async ({ provider: name, key, save: keep }) => {
        const variable = KEY_VARS[name];
        env[variable] = key;
        const out = [];
        if (keep) {
          const file = saveCredential(pureHome(), variable, key);
          out.push(`saved ${variable} to ${tilde(file)}` + (process.platform === "win32" ? " (in your user profile)" : " with permissions 0600, so only you can read it"));
        } else out.push(`${variable} is set for this session only; nothing was written to disk`);
        if (!switchModel(`${name}/${DEFAULT_MODELS[name]}`, true)) throw new Error(`cannot use ${variable}`);
        remember({ provider: name, model: session.model });
        session.forgetModels();
        return [...out, `provider ${name} saved to ${tilde(userConfigFile(pureHome()))}; now pick the default model`];
      },
      efforts: () => (session.effortOff ? undefined : session.modelInfo()?.efforts),
      command,
      reset: () => session.reset(),
      sessions: () => ({
        list: store.list().map((m) => ({ id: m.id, updated: m.updated, firstPrompt: m.title, turns: m.turns, model: m.model })),
        current: session.id ?? undefined,
      }),
      replay: () => session.replay(),
      describeError,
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
      historyFile: path.join(env.PURE_HOME || path.join(os.homedir(), ".pure"), "history.jsonl"), mode: opt.yes || (allowed.has("write") && allowed.has("exec")) ? "auto" : allowed.has("write") ? "accept-edits" : (config.mode ?? "ask"),
      theme: config.theme,
      ...(firstRun ? { firstRun: { home: pureHome() } } : {}),
    },
  );
  tui = ui;
  void session.models();
  await ui.start();
  farewell();
  process.exit(0);
}
