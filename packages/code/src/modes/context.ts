// What every mode works with: the session, the settings it was started with, the running task, and how a
// write/exec call that --allow doesn't cover is decided. main.ts builds one; the modes read and update it.
import type { Env } from "@pure-agent/ai";
import type { CanUseTool, Permission, Run } from "@pure-agent/core";
import type { CliOptions } from "../cli/args.js";
import type { PureConfig } from "../config/settings.js";
import type { AgentSession } from "../session/agent-session.js";
import type { LineInput } from "./interactive/lines.js";
import type { PrettyRenderer } from "./render.js";
import type { McpHub } from "@pure-agent/mcp";
import type { HookSet } from "../config/hooks.js";
import type { McpSet } from "../config/mcp.js";
import type { SkillsResult } from "../config/skills.js";

export type ModeName = "rpc" | "json" | "pretty";

export interface ModeContext {
  mode: ModeName;
  opt: CliOptions;
  env: Env;
  config: PureConfig;
  session: AgentSession;
  /** Permissions that run without asking; the plain prompt's "always" adds to it. */
  allowed: Set<Permission>;
  /** Anthropic-compatible mode (see config/endpoint.ts). */
  compat: boolean;
  /** Where Anthropic credentials come from, checked once at startup; null when there are none. */
  credentials: string | null;
  /** The task that is running, for Ctrl+C and the RPC protocol. */
  current: Run | null;
  /** SIGTERM arrived: the task was interrupted to exit (with 143). */
  terminated?: boolean;
  /** True once the interactive prompt is up: hints may then name slash commands. */
  interactive: boolean;
  /** Decides the write/exec calls --allow doesn't cover. Each mode sets its own. */
  approve: CanUseTool;
  /** Human-readable output for the plain modes. */
  renderer: PrettyRenderer;
  /** The plain line prompt, made on first use. */
  lines: LineInput;
  /** Configured hooks, for /hooks. */
  hooks: HookSet;
  /** Skills found at startup or at the last /skills reload, with their problems; reload() looks again. */
  skills: SkillsResult & { reload(): SkillsResult };
  /** MCP servers: what is declared and approved, and the live connections. */
  mcp: { set: McpSet; hub: McpHub };
}

/** One JSON object per line on stdout. */
export const emit = (obj: object): void => void process.stdout.write(JSON.stringify(obj) + "\n");

/** All of stdin, trimmed: the task when it is piped in. */
export async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8").trim();
}
