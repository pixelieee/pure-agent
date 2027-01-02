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
/** Programs that bring something from elsewhere without an address in the command, also by their path or in quotes. */
const FETCHES =
  /(?<![\w.-])(curl|wget|iwr|irm|invoke-webrequest|invoke-restmethod|gh|glab|ssh|scp|sftp|ftp|telnet|git(?:\s+-[cC]\s+\S+)*\s+(?:fetch|pull|clone|ls-remote)|(?:npm|pnpm|yarn)\s+(?:view|info|show|search)|pip3?\s+download|docker\s+(?:run|pull|exec))(?:\.exe)?(?=["']?(?:\s|$))/i;
/** The user's folder, or one of the system, by a name that the shell fills in. */
const FOLDERS = "HOME|USERPROFILE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|PUBLIC|TEMP|TMP|TMPDIR|ONEDRIVE\\w*|XDG_\\w+";
const NAMED = new RegExp(`(?:^|[\\s"'=:(])~(?=[\\\\/\\s"')]|$)|\\$(?:env:|\\{(?:env:)?)?(?:${FOLDERS})\\b|%(?:${FOLDERS})%`, "i");
/** What tool_search tells is what the servers say of their tools. */
const A_SERVER = "an MCP server";
const AWAY = "files outside the project";
/** The tools of pure that bring nothing from elsewhere; `read` and the shell are looked at. */
const OWN = new Set([
  "read",
  "write",
  "edit",
  "glob",
  "grep",
  "ls",
  "shell",
  "shell_output",
  "shell_stop",
  "ask_user",
  "checklist",
  "skill",
  "remember",
]);
/** As many sources are named; that there are more is said. */
const MAX_SOURCES = 10;

/** Whether a command names a file or a folder outside of `root`, as far as its words show: `..`, `~`, `$HOME`, a full path. */
function leaves(command: string, root: string): boolean {
  if (NAMED.test(command)) return true;
  let at = root;
  for (const part of command.replace(/\b[a-z][a-z\d+.-]{1,9}:\/\/\S*/gi, "").split(/&&|\|\||[;|\n]/)) {
    const words = part.match(/"[^"]*"|'[^']*'|[^\s"'=<>()]+/g) ?? [];
    const paths = words.map((w) => w.replace(/^["']|["']$/g, "")).filter((w) => /^(?:[a-z]:)?[\\/]|(?:^|[\\/])\.\.(?:[\\/]|$)/i.test(w));
    for (const p of paths) {
      // Not a path: `dir /b`, and where output is thrown away.
      if (/^\/\w{1,2}$/.test(p) || /^\/dev\/(?:null|std\w+|tty)$/.test(p)) continue;
      const full = process.platform === "win32" ? p.replace(/^\/([a-z])(?=\/|$)/i, "$1:/") : p;
      if (!inside(root, path.resolve(at, full))) return true;
    }
    const to = /^\s*(?:cd|pushd|set-location)\s+("[^"]*"|'[^']*'|\S+)/i.exec(part)?.[1]?.replace(/^["']|["']$/g, "");
    if (to) at = path.resolve(at, process.platform === "win32" ? to.replace(/^\/([a-z])(?=\/|$)/i, "$1:/") : to);
  }
  return false;
}

/** A sub-agent of which nobody knows what it read. */
const A_SUB_AGENT = "a sub-agent";

/** What a call brought into the conversation that neither the user nor the project wrote, as far as its input shows. */
function sourcesOf(name: string, input: unknown, root?: string): string[] {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  if (name === "tool_call" && typeof o.name === "string") return sourcesOf(o.name, o.arguments, root);
  const server = /^mcp__(.+?)__/.exec(name)?.[1];
  if (server) return [`mcp:${server}`];
  if (name === "agent") return [A_SUB_AGENT];
  if (name === "tool_search") return [A_SERVER];
  if (name === "shell" && typeof o.command === "string") {
    const hosts = hostsIn(o.command);
    const program = FETCHES.exec(o.command)?.[1];
    const named =
      hosts.length || !program
        ? hosts
        : [
            program
              .toLowerCase()
              .replace(/^git\b.*/s, "git")
              .replace(/\s+/g, " "),
          ];
    return root && leaves(o.command, root) ? [...named, AWAY] : named;
  }
  const away = root && typeof o.path === "string" && (o.path.startsWith("~") || !inside(root, path.resolve(root, o.path)));
  if (away) return [AWAY];
  return OWN.has(name) ? [] : [name];
}

/**
 * The outside sources that a conversation has read, each once: MCP servers, also those that only gave guidance, sub-agents, hosts and programs in shell commands,
 * files outside of `root`, the project. A sub-agent that was `followed` from its start to its end counts for what it read.
 */
export function outsideOf(log: readonly LogEvent[], root?: string, followed?: Followed): string[] {
  const found = new Set<string>();
  for (const e of log) {
    if (e.type === "notice" && e.source === "swarm") found.add("a swarm's worker");
    // An MCP server's own guidance is in the system prompt.
    if (e.type === "catalog") for (const i of e.instructions ?? []) if (i.text.trim()) found.add(i.source);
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
  // By the call's id, which another conversation can have too: so both are emptied when one ends.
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
  const forget = (): undefined => {
    ended.clear();
    running.clear();
  };
  return {
    of: (id) => ended.get(id),
    hooks: [
      { name: "follow-sub-agents", event: "PreToolUse", run: begin },
      { name: "follow-sub-agents", event: "PostToolUse", matcher: "agent", run: end },
      { name: "follow-sub-agents", event: "PostToolUseFailure", matcher: "agent", run: end },
      { name: "follow-sub-agents", event: "SessionEnd", run: forget },
    ],
  };
}
