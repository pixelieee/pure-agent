// The command line: options, --help, and checks of option values that need nothing but the values.
// Each check throws an Error whose message is what pure prints after "pure: ".
import { parseArgs as parseNodeArgs } from "node:util";
import { DEFAULT_MODELS, PROVIDERS } from "@pure-agent/ai";
import { coreTools, toolsByName, type Permission, type Tool } from "@pure-agent/core";
import { PRESETS, type Preset } from "../config/settings.js";
import { commandHelp } from "../commands/parse.js";

export const HELP = `pure — a minimal, composable coding agent

Usage:
  pure [options]               interactive session
  pure -c                      continue the latest session of this directory
  pure [options] "<task>"      run one task and exit; piped stdin is added to it in a <stdin> block
  pure [options] -             run one task read from stdin
  pure --rpc [options]         stdio JSON-lines protocol (see README)

Options:
  -C, --cwd <dir>            working directory; file access is confined to it (default: current)
  -P, --provider <name>      ${PROVIDERS.join(" | ")} (default: $PURE_PROVIDER, else
                             from the credentials that are set; see below)
  -m, --model <id>           model id, or <provider>/<id> (openai/gpt-6.2-sol, anthropic/opus); for
                             anthropic also opus | sonnet | haiku | fable (default: $PURE_MODEL,
                             $ANTHROPIC_MODEL, or ${Object.entries(DEFAULT_MODELS)
                               .filter(([, m]) => m)
                               .map(([p, m]) => `${m} on ${p}`)
                               .join(", ")})
  -e, --effort <level>       minimal | low | medium | high | xhigh | max (default: $PURE_EFFORT,
                             else the config file, else high); a level the model doesn't take
                             becomes the nearest one it does
      --preset <name>        code (default): all of pure. core: only @pure-agent/core's tools
                             (read, write, edit, shell), no sub-agents, ask_user or MCP servers;
                             AGENTS.md, skills and hooks still apply. Also "preset" in the config file
  -t, --tools <list>         comma-separated (default: ${coreTools.map((t) => t.name).join(",")})
                             available: ${Object.keys(toolsByName).join(",")}; "none" for no tools
  -s, --system-prompt <text|@file>
                             replace pure's own system prompt (AGENTS.md and skills still follow)
      --append-system-prompt <text|@file>
                             add to the end of the system prompt (repeatable); sub-agents don't get it
  -a, --allow <list>         run these without asking: write, exec, or all; and protected, which
                             only names turn on: writes to .git, .pure, .claude, .vscode and the
                             like always ask otherwise
  -y, --yes                  same as --allow all
      --yolo                 everything runs without asking, protected paths too (--allow
                             all,protected); for a container or a throwaway checkout
      --pass-env <names>     let commands see these environment variables, comma-separated or
                             repeated (default: $PURE_PASS_ENV); keys, tokens and passwords are
                             otherwise removed from what commands inherit
      --swarm                swarm mode: the agent splits the task among workers that run at the
                             same time, each its own pure process (see /swarm)
  -j, --json                 print events as NDJSON
      --rpc                  stdio JSON-lines protocol
      --session <file>       load the log from this .jsonl file and save it back at each step
      --save                 with --rpc: save the conversation as a session, as the other modes do by default
      --checklist            with --rpc: give the model a tool for a list of its steps, for the client to show
      --no-session           don't save the session
  -c, --continue             continue the latest saved session of this directory
      --resume <id>          continue a saved session (id, id prefix, or number from /resume)
      --max-turns <n>        stop a task after this many model turns (default: no limit)
      --json-schema <json|@file>
                             one-shot runs: the answer is JSON in this shape (an object schema), printed
                             alone on stdout; exit 1 if the model gives no valid one
      --timeout <duration>   stop a task after this long: 90s, 30m, 2h
                             (one-shot runs: the model is told both limits, and gets a last turn without
                             tools to sum up; then exit 3)
      --no-thinking          don't stream thinking summaries
      --no-hooks             run no hooks (from ~/.pure/config.json or .pure/config.json)
      --trust-hooks          run this project's hooks without approval, for this run only
      --no-context-files     don't read AGENTS.md (or CLAUDE.md) instruction files, nor memory
      --mcp-config <file>    also start the MCP servers in this mcp.json (repeatable)
      --no-mcp               start no MCP servers
      --trust-project-mcp    start this project's MCP servers (.mcp.json) without approval, for this run only
      --compat               Anthropic-compatible endpoint: send standard Messages fields only (no
                             thinking, effort, caching, betas). Also PURE_COMPAT=1; on by itself for
                             DeepSeek, Moonshot, Zhipu, MiniMax and DashScope hosts
      --no-compat            always send the full request
      --plain                interactive mode as plain lines, without the full-screen input and status line
      --banner               print the start-screen portrait and exit
  -v, --version              print the version and exit
  -h, --help                 show this help

Interactive commands (type / to list them as you type; Tab completes):
${commandHelp()}
To send text that starts with /, double it: //text sends /text. "/ " and paths like /src/app.ts go as typed.
Ctrl+C interrupts the task.
Without a terminal (or with --json), write/exec calls not covered by --allow are denied.
Exit status for one task: 0 finished, 1 error or stopped early (max turns, refusal, max tokens), 130 interrupted.
With --rpc they are sent as approval_request events, unless the mode the client set decides.

Providers and credentials (when no flag, variable or setting names a provider, the first one whose credentials are set is used):
  anthropic          ANTHROPIC_API_KEY, ANTHROPIC_AUTH_TOKEN, or a profile from \`ant auth login\`;
                     Anthropic-compatible endpoints: ANTHROPIC_BASE_URL plus ANTHROPIC_AUTH_TOKEN
  openai             OPENAI_API_KEY, optional OPENAI_BASE_URL (Responses API)
  openai-compatible  OPENAI_BASE_URL and OPENAI_API_KEY (Chat Completions), with -m
  your own           any other Chat Completions, Responses or Messages host: /provider, or "providers" in
                     ~/.pure/config.json; chosen by name (-P name, -m name/model)
HTTPS_PROXY / HTTP_PROXY / NO_PROXY are honoured on Node 24 and later.`;

const OPTIONS = {
  cwd: { type: "string", short: "C" },
  provider: { type: "string", short: "P" },
  model: { type: "string", short: "m" },
  effort: { type: "string", short: "e" },
  preset: { type: "string" },
  tools: { type: "string", short: "t" },
  "system-prompt": { type: "string", short: "s" },
  /** The old name of --system-prompt. */
  system: { type: "string" },
  "append-system-prompt": { type: "string", multiple: true },
  allow: { type: "string", short: "a" },
  "pass-env": { type: "string", multiple: true },
  yes: { type: "boolean", short: "y", default: false },
  yolo: { type: "boolean", default: false },
  swarm: { type: "boolean", default: false },
  /** Not in --help: this process is a swarm's worker (session/worker.ts): no sub-agents, nobody to ask. */
  worker: { type: "boolean", default: false },
  json: { type: "boolean", short: "j", default: false },
  rpc: { type: "boolean", default: false },
  session: { type: "string" },
  save: { type: "boolean", default: false },
  checklist: { type: "boolean", default: false },
  "no-session": { type: "boolean", default: false },
  continue: { type: "boolean", short: "c", default: false },
  resume: { type: "string" },
  "max-turns": { type: "string" },
  timeout: { type: "string" },
  "json-schema": { type: "string" },
  "no-thinking": { type: "boolean", default: false },
  "no-hooks": { type: "boolean", default: false },
  "trust-hooks": { type: "boolean", default: false },
  "no-context-files": { type: "boolean", default: false },
  "mcp-config": { type: "string", multiple: true },
  "no-mcp": { type: "boolean", default: false },
  "trust-project-mcp": { type: "boolean", default: false },
  compat: { type: "boolean", default: false },
  "no-compat": { type: "boolean", default: false },
  plain: { type: "boolean", default: false },
  help: { type: "boolean", short: "h", default: false },
  version: { type: "boolean", short: "v", default: false },
  banner: { type: "boolean", default: false },
} as const;

/** The options and positional words of `argv` (without the node and script paths). Throws on an unknown or malformed option. */
export function parseArgs(argv: string[] = process.argv.slice(2)) {
  const { values, positionals } = parseNodeArgs({ args: argv, allowPositionals: true, options: OPTIONS });
  return { opt: values, positionals };
}

export type CliOptions = ReturnType<typeof parseArgs>["opt"];

/**
 * Flags a swarm's workers run with too: what they may see and load. Approvals are the lead's to give, so --allow is not one,
 * nor are --trust-hooks and --trust-project-mcp: see config/worker-trust.ts.
 */
const FOR_WORKERS = [
  "cwd",
  "preset",
  "tools",
  "system-prompt",
  "system",
  "pass-env",
  "max-turns",
  "no-thinking",
  "no-hooks",
  "no-context-files",
  "mcp-config",
  "no-mcp",
  "compat",
  "no-compat",
] as const satisfies readonly (keyof CliOptions)[];

/** The command line of a swarm worker: this session's flags, then what is the worker's own. */
export function workerArgs(
  opt: CliOptions,
  own: { model: string; effort: string; session: string; tools?: readonly string[]; prompt?: string; cwd?: string },
): string[] {
  const args = ["--rpc", "--worker", `--model=${own.model}`, `--effort=${own.effort}`, `--session=${own.session}`];
  for (const name of FOR_WORKERS) {
    if ((name === "tools" && own.tools) || (name === "cwd" && own.cwd)) continue;
    const v = opt[name];
    if (v === true) args.push(`--${name}`);
    else if (Array.isArray(v)) args.push(...v.map((x) => `--${name}=${x}`));
    else if (typeof v === "string") args.push(`--${name}=${v}`);
  }
  if (own.tools) {
    // A role narrows the session's tools; it doesn't add to them.
    const mine = opt.tools === undefined ? own.tools : own.tools.filter((t) => parseTools(opt.tools).some((x) => x.name === t));
    args.push(`--tools=${mine.join(",") || "none"}`);
  }
  if (own.cwd) args.push(`--cwd=${own.cwd}`);
  if (own.prompt) args.push(`--append-system-prompt=@${own.prompt}`);
  return args;
}

/** --preset, else the config file's preset, else code. */
export function parsePreset(flag: string | undefined, configured: Preset | undefined): Preset {
  if (flag === undefined) return configured ?? "code";
  if (!(PRESETS as readonly string[]).includes(flag)) throw new Error(`--preset takes ${PRESETS.join(" or ")} (got "${flag}")`);
  return flag as Preset;
}

/** --tools: the named tools; "none" for no tools; unset for the default set. */
export function parseTools(spec: string | undefined): Tool[] {
  if (spec === undefined) return coreTools;
  const names = spec
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.includes("none")) return [];
  return names.map((n) => {
    const tool = Object.hasOwn(toolsByName, n) ? toolsByName[n] : undefined;
    if (!tool) throw new Error(`unknown tool "${n}" (available: ${Object.keys(toolsByName).join(", ")})`);
    return tool;
  });
}

/** --allow and --yes: the permissions that run without asking (read always does). */
export function parseAllow(yes: boolean, allow: string | undefined): Set<Permission> {
  const allowed = new Set<Permission>(["read"]);
  for (const a of yes
    ? ["all"]
    : (allow ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean)) {
    if (a === "all") ["write", "exec"].forEach((p) => allowed.add(p as Permission));
    else if (a === "write" || a === "exec") allowed.add(a);
    else if (a !== "protected") throw new Error(`--allow takes write, exec, protected or all (got "${a}")`);
  }
  return allowed;
}

/** --timeout: "90s", "30m", "2h", or seconds; at most a day. Milliseconds. */
export function parseTimeout(value: string): number {
  const m = /^(\d+(?:\.\d+)?)(s|m|h)?$/.exec(value.trim());
  const ms = m ? Number(m[1]) * { s: 1_000, m: 60_000, h: 3_600_000 }[(m[2] ?? "s") as "s" | "m" | "h"] : Number.NaN;
  if (!(ms >= 1_000 && ms <= 86_400_000)) throw new Error("--timeout takes a duration such as 90s, 30m or 2h (1 second to 24 hours)");
  return Math.round(ms);
}

/** --max-turns: a positive integer. */
export function parseMaxTurns(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) throw new Error("--max-turns must be a positive integer");
  return n;
}

/**
 * Variables commands may see although they look like secrets: --pass-env (repeatable, comma-separated) and
 * PURE_PASS_ENV. Only the user sets these, never a project's config file, which comes with the repository.
 */
export function parsePassEnv(flags: readonly string[] | undefined, env: Record<string, string | undefined>): string[] {
  const names = [...(flags ?? []), env.PURE_PASS_ENV ?? ""]
    .flatMap((v) => v.split(","))
    .map((v) => v.trim())
    .filter(Boolean);
  for (const name of names) if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(`--pass-env takes variable names (got "${name}")`);
  return names;
}

/** PURE_MCP_WAIT, in milliseconds: how long after the start the first task of --rpc still waits for the MCP servers. */
export function parseMcpWait({ PURE_MCP_WAIT: value = "" }: Record<string, string | undefined>): number {
  const seconds = value.trim() ? Number(value) : 10;
  if (!(seconds >= 0 && seconds <= 3600)) throw new Error("PURE_MCP_WAIT must be a number of seconds, 0 to 3600");
  return seconds * 1000;
}

/** Whether --allow names "protected" (writes to protected paths run like other writes; "all" and -y don't include it). */
export const allowsProtected = (allow: string | undefined): boolean =>
  (allow ?? "")
    .split(",")
    .map((s) => s.trim())
    .includes("protected");
