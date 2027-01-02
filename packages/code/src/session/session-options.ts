// What a session (AgentSession) is made of: the options it takes, and what it lends to those who make its parts.
import type { CustomProviders, Effort, Env, Provider, ProviderName } from "@pure-agent/ai";
import type { Agent, AgentOptions, BackgroundCommands, LogEvent, Tool } from "@pure-agent/core";
import type { ConfigNotes } from "../config/settings.js";
import type { AgentSession } from "./agent-session.js";
import type { SessionStore } from "./store.js";
import type { PastWorkers } from "./swarm-earlier.js";
import type { Swarm } from "./swarm.js";

/** The agent's options without those that the session sets itself. */
export type AgentSessionAgentOptions = Omit<AgentOptions, "model" | "effort" | "provider" | "log" | "compat" | "client">;

/**
 * Narrow construction-time view of an AgentSession passed to the `agent` factory.
 * Call `agent()` only from runtime callbacks (tools, hooks); reading it during construction throws.
 */
export interface SessionHandle {
  /** Current saved session id, or null until assigned. Safe to call during and after construction. */
  id(): string | null;
  /** Live Agent instance; throws if called before AgentSession construction finishes. */
  agent(): Agent;
  /** Emit a notice through the session's active notification handler. */
  notify(text: string): void;
}

/** Makes a session's swarm, receiving the live AgentSession so callers need not close over a late-assigned variable. */
export type SessionSwarm = (dir: string, past: PastWorkers, session: AgentSession) => { swarm: Swarm; tools: Tool[] };

export interface AgentSessionOptions {
  /** What every agent of the session is made with: system prompt, tools, executor or cwd, gate, limits. May be a factory receiving a SessionHandle. */
  agent: AgentSessionAgentOptions | ((session: SessionHandle) => AgentSessionAgentOptions);
  provider: ProviderName;
  /** The provider's API, from createProvider(provider, env); undefined for anthropic (the Agent's default). */
  api: Provider | undefined;
  /** Why this provider was chosen ("--provider", "OPENAI_API_KEY", ...), for /status. */
  providerWhy: string;
  model: string;
  effort: Effort;
  /** Anthropic-compatible mode: send only standard Messages fields. */
  compat: boolean;
  /** Where provider keys and base URLs are read from when switching provider. */
  env: Env;
  /** This directory's saved sessions. */
  store: SessionStore;
  /** --session: the conversation lives in this file instead of the store. */
  file?: string;
  /** Where the model lists are kept between runs, so /model opens at once (refreshed in the background). */
  modelCache?: string;
  /** The user's own providers, from their settings. */
  providers?: CustomProviders;
  /** What the settings files say besides: a provider with a mistake in its entry is none, but its name is known. */
  notes?: ConfigNotes;
  /** A conversation to continue: its log, and its id and creation time in the store when it came from there. */
  resume?: { log: LogEvent[]; id?: string; created?: number; draw?: boolean };
  /**
   * Tools to declare to the model directly, asked for once, just before the first task: MCP servers with
   * `exposure: "direct"` that are connected by then (McpHub.directTools). Later ones stay deferred.
   */
  direct?: () => Tool[];
  /** What the next task's agent has otherwise than the one before, such as MCP tools once there are some. Asked before each. */
  renew?: (session: AgentSession) => Partial<AgentOptions> | undefined;
  /** The background commands of the session, whose tools are among the agent's. Absent: a command ends with its call. */
  commands?: BackgroundCommands;
  /** Makes the swarm for /swarm, --swarm and --rpc. Absent: the session has no swarm mode. */
  swarm?: SessionSwarm;
  /** The prompts come from another agent, not a person (a swarm's worker): "/skill:name" in one is plain text. */
  worker?: boolean;
}
