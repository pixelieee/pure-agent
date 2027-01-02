// What every mode works with: the session, the settings it was started with, the running task, and how a
// write/exec call that --allow doesn't cover is decided. main.ts builds one; the modes read and update it.
import type { Env } from "@pure-agent/ai";
import type { CommandInfo, AskUser, Permission, Run, Tool, ToolCall } from "@pure-agent/core";
import type { CliOptions } from "../cli/args.js";
import type { PureConfig } from "../config/settings.js";
import type { AgentSession } from "../session/agent-session.js";
import type { AgentSet } from "../session/agent-set.js";
import { providerProblem } from "../session/no-provider.js";
import type { LineInput } from "./interactive/lines.js";
import { jsonLine } from "../common/json-lines.js";
import type { Approvals } from "./approvals.js";
import type { PrettyRenderer } from "./render.js";
import type { McpHub } from "@pure-agent/mcp";
import type { HookSet } from "../config/hooks.js";
import type { McpDefs, McpSet } from "../config/mcp.js";
import type { Memory } from "../config/memory-set.js";
import type { SkillsResult } from "../config/skills.js";

export type ModeName = "rpc" | "json" | "pretty";

/**
 * Decides a write/exec call, as core's CanUseTool does. `from`: the swarm worker that made it; absent for the session's own.
 * `asksInPlan`: the user lets the tool ask in plan mode.
 */
export type Approve = (
  call: ToolCall,
  tool: Pick<Tool, "name" | "permission">,
  signal: AbortSignal,
  opts?: { ask?: string; from?: string; asksInPlan?: boolean },
) => boolean | "ask" | { deny: string } | Promise<boolean | "ask" | { deny: string }>;

export interface ModeContext {
  mode: ModeName;
  opt: CliOptions;
  env: Env;
  /** What the shell set in `env`, before the saved keys were added (see shellEnv). */
  shell: Env;
  config: PureConfig;
  session: AgentSession;
  /** Permissions that run without asking; the plain prompt's "always" adds to it. */
  allowed: Set<Permission>;
  /** --yolo: writes to protected paths don't ask while `on`; the TUI's yolo mode sets it, and a mode set over --rpc ends it. */
  bypass: { on: boolean };
  /** The permission mode, "always" rules and waiting calls of --rpc, which its client answers; the TUI keeps its own, and only its mode is here too. */
  approvals: Approvals;
  /** Whether the model is reminded to talk with the user while it works; /narrate changes it. `reaches`: false in a session that has no such reminders. */
  narrate: { on: boolean; readonly reaches: boolean };
  /** Anthropic-compatible mode (see config/endpoint.ts). */
  compat: boolean;
  /** Where Anthropic credentials come from, checked once at startup; null when there are none. */
  credentials: string | null;
  /** The key and endpoint variables typed in this process (see ProviderContext in config/configure-provider.ts). */
  typed: Set<string>;
  /** The task that is running, for Ctrl+C and the RPC protocol. */
  current: Run | null;
  /** SIGTERM arrived: the task was interrupted to exit (with 143). */
  terminated?: boolean;
  /** True once the interactive prompt is up: hints may then name slash commands. */
  interactive: boolean;
  /** Decides the write/exec calls --allow doesn't cover. Each mode sets its own. */
  approve: Approve;
  /** Who answers ask_user's questions in this mode (the tool is listed only where someone can). */
  askUser: AskUser;
  /** Tells the user that a swarm worker ended; the TUI shows it, the other modes print the worker's events. */
  swarmNote: (text: string) => void;
  /** Called when a command goes to the background, and when it has ended. */
  commandChanged: (command: CommandInfo) => void;
  /** Human-readable output for the plain modes. */
  renderer: PrettyRenderer;
  /** The plain line prompt, made on first use. */
  lines: LineInput;
  /** Configured hooks, for /hooks. */
  hooks: HookSet;
  /** Skills found at startup or at the last /skills reload, with their problems; reload() looks again. */
  skills: SkillsResult & { reload(): SkillsResult };
  /** The memory files, for the user to see and add to. */
  memory: Memory;
  /** What a sub-agent or a swarm's worker can be. */
  agents: AgentSet;
  /** MCP servers: what is declared and approved, and the live connections. load() reads the files again (see reloadMcp). `since`: when servers were last started, by Date.now(). */
  mcp: { set: McpSet; hub: McpHub; load(): McpDefs; since: number };
  /** Tools whose names start like this may be others now: the user's "always" for them no longer counts. */
  forgetTools: (prefix: string) => void;
}

type Setup = Pick<ModeContext, "session" | "credentials" | "env">;

/** Whether Anthropic can be used: with a key, also one given to this process, or with a token or an `ant` profile. */
export const anthropicReady = ({ credentials, env }: Pick<ModeContext, "credentials" | "env">): boolean => !!credentials || !!env.ANTHROPIC_API_KEY;

/** No provider is set up: the chosen one can't be used, or none was; then Anthropic is what is left, and it has no credentials either. */
export const needsSetup = (ctx: Setup): boolean =>
  providerProblem(ctx.session) !== undefined || (ctx.session.providerName === "anthropic" && !anthropicReady(ctx));

/** Why no request can go out, for a client; undefined when one can. */
export function noProvider(ctx: Setup): string | undefined {
  const problem = providerProblem(ctx.session);
  return needsSetup(ctx) ? `no provider is set up${problem ? `: ${problem}` : ""}` : undefined;
}

/** One JSON object per line on stdout. */
export const emit = (obj: object): void => void process.stdout.write(jsonLine(obj));

/** The most pure reads from stdin: 10 MB. */
export const STDIN_CAP = 10 * 1024 * 1024;

/** All of stdin, trimmed: the task (or more input for it) when it is piped in; null past STDIN_CAP. */
export async function readStdin(): Promise<string | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += (chunk as Buffer).length;
    if (size > STDIN_CAP) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}
