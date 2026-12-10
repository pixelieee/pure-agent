#!/usr/bin/env node
// pure — the Pure Agent command line.
//   pure                     interactive
//   pure "task"              one task, human-readable
//   pure --json "task"       one task, events as NDJSON (task may also come on stdin)
//   pure --rpc               long-lived stdio JSON-lines protocol for IDEs and harnesses
import fs from "node:fs";
import readline from "node:readline/promises";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import {
  Agent,
  DEFAULT_MODEL,
  coreTools,
  fromJSONL,
  toJSONL,
  toolsByName,
  type CanUseTool,
  type Effort,
  type Envelope,
  type LogEvent,
  type Permission,
  type Run,
  type StopReason,
  type Tool,
} from "@pure-agent/core";
import { printBanner } from "./banner.js";
import { c, PrettyRenderer, previewCall, safe } from "./render.js";

const HELP = `pure — a minimal, composable coding agent

Usage:
  pure [options]               interactive session
  pure [options] "<task>"      run one task and exit (the task may also come on stdin)
  pure --rpc [options]         stdio JSON-lines protocol (see README)

Options:
  -C, --cwd <dir>            working directory; file access is confined to it (default: current)
  -m, --model <id>           model (default: ${DEFAULT_MODEL})
  -e, --effort <level>       low | medium | high | xhigh | max (default: high)
  -t, --tools <list>         comma-separated (default: ${coreTools.map((t) => t.name).join(",")})
                             available: ${Object.keys(toolsByName).join(",")}; "none" for no tools
  -s, --system <text|@file>  replace the system prompt
  -a, --allow <list>         run these without asking: write, exec, or all
  -y, --yes                  same as --allow all
  -j, --json                 print events as NDJSON
      --rpc                  stdio JSON-lines protocol
      --session <file>       load the log from this .jsonl file and save it back after each task
      --max-turns <n>        max model turns per task (default: 100)
      --no-thinking          don't stream thinking summaries
  -h, --help                 show this help

Interactive: /reset clears the conversation, /exit quits, Ctrl+C interrupts the task.
Without a terminal (or with --json), write/exec calls not covered by --allow are denied.
Exit status for one task: 0 finished, 1 error or stopped early (max turns, refusal, max tokens), 130 interrupted.
With --rpc they are sent as approval_request events.

Credentials: \`ant auth login\`, or set ANTHROPIC_API_KEY.`;

const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

function fail(msg: string): never {
  process.stderr.write(`pure: ${msg}\n`);
  process.exit(2);
}

const { values: opt, positionals } = (() => {
  try {
    return parseArgs({
      allowPositionals: true,
      options: {
        cwd: { type: "string", short: "C" },
        model: { type: "string", short: "m", default: DEFAULT_MODEL },
        effort: { type: "string", short: "e", default: "high" },
        tools: { type: "string", short: "t" },
        system: { type: "string", short: "s" },
        allow: { type: "string", short: "a" },
        yes: { type: "boolean", short: "y", default: false },
        json: { type: "boolean", short: "j", default: false },
        rpc: { type: "boolean", default: false },
        session: { type: "string" },
        "max-turns": { type: "string", default: "100" },
        "no-thinking": { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (err) {
    fail((err as Error).message);
  }
})();

if (opt.help) {
  console.log(HELP);
  process.exit(0);
}

// ---------- configuration ----------

const mode: "rpc" | "json" | "pretty" = opt.rpc ? "rpc" : opt.json ? "json" : "pretty";
const effort = opt.effort as Effort;
if (!EFFORTS.includes(effort)) fail(`--effort must be one of ${EFFORTS.join(", ")}`);
const maxTurns = Number(opt["max-turns"]);
if (!Number.isInteger(maxTurns) || maxTurns < 1) fail("--max-turns must be a positive integer");

let tools: Tool[] = coreTools;
if (opt.tools !== undefined) {
  const names = opt.tools.split(",").map((s) => s.trim()).filter(Boolean);
  tools = names.includes("none")
    ? []
    : names.map((n) => (Object.hasOwn(toolsByName, n) ? toolsByName[n] : undefined) ?? fail(`unknown tool "${n}" (available: ${Object.keys(toolsByName).join(", ")})`));
}

const allowed = new Set<Permission>(["read"]);
for (const a of opt.yes ? ["all"] : (opt.allow ?? "").split(",").map((s) => s.trim()).filter(Boolean)) {
  if (a === "all") ["write", "exec"].forEach((p) => allowed.add(p as Permission));
  else if (a === "write" || a === "exec") allowed.add(a);
  else fail(`--allow takes write, exec or all (got "${a}")`);
}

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

const interactiveTTY = mode === "pretty" && process.stdin.isTTY === true && process.stdout.isTTY === true;

// ---------- terminal I/O ----------

let rl: readline.Interface | null = null;
let current: Run | null = null;
const renderer = new PrettyRenderer("agent");

function onInterrupt() {
  if (current) current.send({ type: "interrupt" });
  else process.exit(130);
}
process.on("SIGINT", onInterrupt);

function getRl(): readline.Interface {
  if (!rl) {
    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.on("SIGINT", onInterrupt);
  }
  return rl;
}

/** RPC: approval requests still waiting for an answer, and whether the client closed its input. */
const pendingApprovals = new Set<string>();
let inputClosed = false;

const canUseTool: CanUseTool = async (call, tool, signal) => {
  if (allowed.has(tool.permission)) return true;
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

let agent: Agent;
try {
  agent = new Agent({ model: opt.model, effort, system, tools, cwd: opt.cwd, maxTurns, canUseTool, log, showThinking: !opt["no-thinking"] });
} catch (err) {
  fail(err instanceof Error && "code" in err && err.code === "ENOENT" ? `no such directory: ${opt.cwd}` : String(err));
}

const emit = (obj: object) => process.stdout.write(JSON.stringify(obj) + "\n");

function describeError(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) return "authentication failed — run `ant auth login` or set ANTHROPIC_API_KEY";
  if (err instanceof Anthropic.RateLimitError) return "rate limited — try again shortly";
  if (err instanceof Anthropic.APIError) return `API error ${err.status ?? ""}: ${err.message}`;
  if (err instanceof Anthropic.AnthropicError && /authentication/i.test(err.message)) return "no credentials — run `ant auth login` or set ANTHROPIC_API_KEY";
  return err instanceof Error ? err.message : String(err);
}

function save() {
  if (opt.session) fs.writeFileSync(opt.session, toJSONL(agent.log));
}

/** Run one task. Returns how it stopped, or "error". */
async function runTask(task: string): Promise<StopReason | "error"> {
  current = agent.stream(task);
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
    save();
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
  emit({ type: "ready", model: agent.model, cwd: agent.executor.cwd, tools: agent.tools.map((t) => t.name) });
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
        agent.reset();
        save();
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

  const auto = [...allowed].filter((p) => p !== "read");
  await printBanner([
    `${c.bold("Pure Agent")} ${c.gray("· the real pure agent")}`,
    "",
    `${c.gray("model ")} ${agent.model} ${c.gray(`· effort ${effort}`)}`,
    `${c.gray("cwd   ")} ${agent.executor.cwd}`,
    `${c.gray("tools ")} ${agent.tools.map((t) => t.name).join(", ") || "none"}`,
    auto.length ? c.yellow(`auto-approving ${auto.join(", ")}`) : c.gray("writes and commands ask first"),
    "",
    c.gray("/help · /reset · /exit · Ctrl+C interrupts"),
  ]);
  for (;;) {
    let line: string;
    try {
      line = (await getRl().question(c.bold(c.blue("\n› ")))).trim();
    } catch {
      break;
    }
    if (!line) continue;
    if (line === "/exit" || line === "/quit") break;
    if (line === "/help") console.log(HELP);
    else if (line === "/reset") {
      agent.reset();
      save();
      console.log(c.gray("conversation cleared"));
    } else await runTask(line);
  }
  rl?.close();
  process.exit(0);
}

main();
