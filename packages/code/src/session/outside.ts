// What in a conversation came from elsewhere: from neither the user nor the project. The remember tool goes by it (see
// remember-tool.ts). It is read off the calls, so a script that downloads something is not noticed.
import path from "node:path";
import type { Hook, HookInput, LogEvent } from "@pure-agent/core";
import { inside } from "../common/repo-root.js";

/** The hosts of the addresses in a command: `https://host/`, and `git@host:`. */
const hostsIn = (command: string): string[] =>
  [...command.matchAll(/\b[a-z][a-z\d+.-]{1,9}:\/\/(?:[^\s/?#\\'"]*@)?([\w.-]+)|(?<=^|[\s'"])[\w.-]+@([\w.-]+):/gi)].map((m) =>
    (m[1] ?? m[2])!.toLowerCase(),
  );
/** Programs that bring something from elsewhere without an address in the command. */
const FETCHES = /(?<![\w./-])(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|gh|glab|ssh|scp|sftp|ftp|telnet)(?:\.exe)?(?=\s)/i;
/** The tools of pure that bring nothing from elsewhere; `read` and the shell are looked at. */
const OWN = new Set(["read", "write", "edit", "glob", "grep", "ls", "shell", "ask_user", "checklist", "skill", "tool_search", "remember"]);
/** Those after which still nobody but the user has spoken. */
const SILENT = new Set(["ask_user", "checklist", "remember"]);
/** As many sources are named; that there are more is said. */
const MAX_SOURCES = 10;

/** A sub-agent of which nobody knows what it read. */
const A_SUB_AGENT = "a sub-agent";

/** What a call brought into the conversation that neither the user nor the project wrote, as far as its input shows. */
function sourcesOf(name: string, input: unknown, root?: string): string[] {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  if (name === "tool_call" && typeof o.name === "string") return sourcesOf(o.name, o.arguments, root);
  const server = /^mcp__(.+?)__/.exec(name)?.[1];
  if (server) return [`mcp:${server}`];
  if (name === "agent") return [A_SUB_AGENT];
  if (name === "shell" && typeof o.command === "string") {
    const hosts = hostsIn(o.command);
    const program = FETCHES.exec(o.command)?.[1];
    return hosts.length || !program ? hosts : [program.toLowerCase()];
  }
  const away = root && typeof o.path === "string" && (o.path.startsWith("~") || !inside(root, path.resolve(root, o.path)));
  if (away) return ["files outside the project"];
  return OWN.has(name) ? [] : [name];
}

/**
 * The outside sources that a conversation has read, each once: MCP servers, sub-agents, hosts and programs in shell commands,
 * files outside of `root`, the project. A sub-agent that was `followed` from its start to its end counts for what it read.
 */
export function outsideOf(log: readonly LogEvent[], root?: string, followed?: Followed): string[] {
  const found = new Set<string>();
  for (const e of log) {
    if (e.type === "notice" && e.source === "swarm") found.add("a swarm's worker");
    if (e.type !== "model_response") continue;
    for (const b of e.message.content)
      if (b.type === "tool_use") for (const s of (b.name === "agent" && followed?.of(b.id)) || sourcesOf(b.name, b.input, root)) found.add(s);
  }
  return found.size > MAX_SOURCES ? [...[...found].slice(0, MAX_SOURCES), "and more"] : [...found];
}

/** What sub-agents brought from elsewhere, by the call that started each. */
export interface Followed {
  /** The sources, none when it read nothing but the project; undefined for a call that was not followed to its end. */
  of(id: string): readonly string[] | undefined;
  /** Hooks for the session's own agent; its sub-agents run them too. */
  hooks: Hook[];
}

/**
 * Follows the sub-agents of a session. A conversation's log has the call that started one, not what it did, so one of an
 * earlier process is not known, nor one that was interrupted. While several run, what one of them read counts for all.
 */
export function followSubAgents(root: string): Followed {
  const running = new Map<string, Set<string>>();
  const ended = new Map<string, readonly string[]>();
  const own = (agent: string) => !agent.includes("/");
  const end = ({ agent, call }: HookInput): undefined => {
    const read = call && own(agent) ? running.get(call.id) : undefined;
    if (!read) return;
    running.delete(call!.id);
    ended.set(call!.id, [...read]);
  };
  const begin = ({ agent, call }: HookInput): undefined => {
    if (!call) return;
    if (own(agent)) {
      if (call.name !== "agent") return;
      ended.delete(call.id);
      running.set(call.id, new Set());
      // What the sub-agents of a sub-agent do is seen here as well.
    } else if (call.name !== "agent") for (const s of sourcesOf(call.name, call.input, root)) for (const read of running.values()) read.add(s);
  };
  return {
    of: (id) => ended.get(id),
    hooks: [
      { name: "follow-sub-agents", event: "PreToolUse", run: begin },
      { name: "follow-sub-agents", event: "PostToolUse", matcher: "agent", run: end },
      { name: "follow-sub-agents", event: "PostToolUseFailure", matcher: "agent", run: end },
    ],
  };
}

/** Whether nobody but the user has said anything yet: the model has read no file and run no command. */
export const onlyTheUser = (log: readonly LogEvent[]): boolean =>
  !log.some(
    (e) =>
      (e.type === "notice" && e.source === "swarm") ||
      (e.type === "model_response" && e.message.content.some((b) => b.type === "tool_use" && !SILENT.has(b.name))),
  );
