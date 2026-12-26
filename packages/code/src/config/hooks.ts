// Hooks from settings files, in Claude Code's shape:
//   "hooks": { "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "./check.sh" }] }] }
// User hooks (~/.pure/config.json) run. Project hooks (.pure/config.json) run only once the user approved each
// one: approval is bound to a hash of the hook and of the script it runs, so an edit needs approving again.
// Hooks in .claude/settings.json are listed (/hooks) but never run: a repository written for another tool
// doesn't get to run code here.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { commandHook, HOOK_EVENTS, type CommandHookSpec, type Hook, type HookEvent } from "@pure-agent/core";
import { readText } from "../common/read-text.js";

export type HookSource = "user" | "project" | "claude";

/** One configured command hook. */
export interface HookDef {
  source: HookSource;
  file: string;
  /** As configured: a core event, or SubagentStop (a Stop of a sub-agent). */
  event: HookEvent | "SubagentStop";
  /** With Claude Code's tool names mapped to pure's (Bash → shell). */
  matcher?: string;
  command: string | string[];
  shell?: CommandHookSpec["shell"];
  timeout?: number;
  onFailure?: "continue" | "block";
  name?: string;
}

/** Claude Code's tool names and pure's. Hook input always carries pure's names and keys. */
export const TOOL_ALIASES: Record<string, string> = {
  Bash: "shell",
  Read: "read",
  Write: "write",
  Edit: "edit",
  MultiEdit: "edit",
  Glob: "glob",
  Grep: "grep",
  LS: "ls",
};

/** A matcher with Claude Code's tool names replaced, when it is a name or a list of names. */
export function aliasMatcher(matcher: string): string {
  if (!/^[\w.-]+(\|[\w.-]+)*$/.test(matcher)) return matcher;
  return [...new Set(matcher.split("|").map((n) => TOOL_ALIASES[n] ?? n))].join("|");
}

const EVENTS = new Set<string>([...HOOK_EVENTS, "SubagentStop"]);
const SHELLS = new Set(["sh", "bash", "powershell", "cmd"]);
const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** The hooks in one settings object's "hooks" field; what can't be used is reported through `warn`. */
export function parseHooks(raw: unknown, source: HookSource, file: string, warn: (msg: string) => void): HookDef[] {
  if (raw === undefined) return [];
  if (!isObject(raw)) return (warn(`${file}: "hooks" should be an object of events; ignored`), []);
  const out: HookDef[] = [];
  for (const [event, groups] of Object.entries(raw)) {
    if (!EVENTS.has(event)) {
      warn(`${file}: hook event "${event}" is not supported, ignored (supported: ${[...EVENTS].join(", ")})`);
      continue;
    }
    if (!Array.isArray(groups)) {
      warn(`${file}: hooks.${event} should be a list; ignored`);
      continue;
    }
    groups.forEach((group, g) => {
      const where = `${file}: hooks.${event}[${g}]`;
      if (!isObject(group) || !Array.isArray(group.hooks)) return warn(`${where} needs a "hooks" list; ignored`);
      if (group.matcher !== undefined && typeof group.matcher !== "string") return warn(`${where}: matcher should be a string; ignored`);
      const matcher = group.matcher ? aliasMatcher(group.matcher) : undefined;
      if (matcher) {
        try {
          if (!/^[\w.-]+(\|[\w.-]+)*$/.test(matcher) && matcher !== "*") new RegExp(matcher);
        } catch {
          return warn(`${where}: matcher "${group.matcher}" is not a valid regular expression; ignored`);
        }
      }
      group.hooks.forEach((h, i) => {
        const at = `${where}.hooks[${i}]`;
        if (!isObject(h)) return warn(`${at} should be an object; ignored`);
        if (h.type !== "command") return warn(`${at}: only "command" hooks are supported (got ${JSON.stringify(h.type)}); ignored`);
        const command = h.command;
        const okCommand =
          (typeof command === "string" && command.trim() !== "") ||
          (Array.isArray(command) && command.length > 0 && command.every((a) => typeof a === "string"));
        if (!okCommand) return warn(`${at}: "command" should be a string or a list of strings; ignored`);
        if (h.timeout !== undefined && !(typeof h.timeout === "number" && h.timeout >= 1 && h.timeout <= 600))
          return warn(`${at}: timeout should be 1 to 600 seconds; ignored`);
        if (h.shell !== undefined && !SHELLS.has(h.shell as string)) return warn(`${at}: shell should be sh, bash, powershell or cmd; ignored`);
        if (h.onFailure !== undefined && h.onFailure !== "continue" && h.onFailure !== "block")
          return warn(`${at}: onFailure should be "continue" or "block"; ignored`);
        if (h.name !== undefined && typeof h.name !== "string") return warn(`${at}: name should be a string; ignored`);
        out.push({
          source,
          file,
          event: event as HookDef["event"],
          ...(matcher ? { matcher } : {}),
          command: command as string | string[],
          ...(h.shell ? { shell: h.shell as CommandHookSpec["shell"] } : {}),
          ...(h.timeout !== undefined ? { timeout: h.timeout as number } : {}),
          ...(h.onFailure ? { onFailure: h.onFailure as "continue" | "block" } : {}),
          ...(h.name ? { name: h.name as string } : {}),
        });
      });
    });
  }
  return out;
}

function readHooks(file: string, source: HookSource, warn: (msg: string) => void): HookDef[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readText(file));
  } catch {
    return []; // missing; a file that isn't JSON is reported by the settings loader (or not ours: .claude)
  }
  return isObject(raw) ? parseHooks(raw.hooks, source, file, warn) : [];
}

/** Every configured hook: the user's, the project's, and (listed, never run) the project's Claude Code hooks. */
export function loadHooks(home: string, projectDir: string, warn: (msg: string) => void = () => {}): HookDef[] {
  return [
    ...readHooks(path.join(home, "config.json"), "user", warn),
    ...readHooks(path.join(projectDir, ".pure", "config.json"), "project", warn),
    ...readHooks(path.join(projectDir, ".claude", "settings.json"), "claude", () => {}),
  ];
}

const inside = (root: string, p: string): boolean => {
  const rel = path.relative(root, p);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

/** Files inside the project that a command names (its scripts), so editing one needs approving again. */
export function scriptsOf(command: string | string[], projectDir: string): string[] {
  const words = Array.isArray(command) ? command : (command.match(/"[^"]*"|'[^']*'|\S+/g) ?? []).map((w) => w.replace(/^["']|["']$/g, ""));
  const root = fs.existsSync(projectDir) ? fs.realpathSync.native(projectDir) : projectDir;
  const files = new Set<string>();
  for (const word of words) {
    const expanded = word.replace(/\$\{?(CLAUDE_PROJECT_DIR|PURE_PROJECT_DIR)\}?/g, projectDir);
    if (!expanded || expanded.startsWith("-")) continue;
    const p = path.resolve(projectDir, expanded);
    try {
      const real = fs.realpathSync.native(p);
      if (inside(root, real) && fs.statSync(real).isFile()) files.add(real);
    } catch {
      // not a file
    }
  }
  return [...files].sort();
}

/** What an approval is bound to: the hook as configured, and the content of the scripts it runs. */
export function hookHash(def: HookDef, projectDir: string): string {
  const h = createHash("sha256");
  const { event, matcher, command, shell, timeout, onFailure } = def;
  h.update(JSON.stringify({ event, matcher, command, shell, timeout, onFailure }));
  for (const file of scriptsOf(command, projectDir)) {
    h.update(`\0${path.relative(projectDir, file)}\0`);
    try {
      h.update(fs.readFileSync(file));
    } catch {
      h.update("(unreadable)");
    }
  }
  return h.digest("hex");
}

/**
 * Approvals of a project's hooks ($PURE_HOME/hook-approvals.json) or MCP servers (mcp-approvals.json): hashes by
 * project directory, in a file private to the user.
 */
export class HookApprovals {
  constructor(readonly file: string) {}

  private read(): Record<string, string[]> {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf8")) as { projects?: unknown };
      return isObject(data.projects) ? (data.projects as Record<string, string[]>) : {};
    } catch {
      return {};
    }
  }

  has(projectDir: string, hash: string): boolean {
    const list = this.read()[projectDir];
    return Array.isArray(list) && list.includes(hash);
  }

  approve(projectDir: string, hashes: string[]): void {
    const projects = this.read();
    projects[projectDir] = [...new Set([...(Array.isArray(projects[projectDir]) ? projects[projectDir] : []), ...hashes])];
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, projects }, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, this.file);
  }
}

/**
 * Throws, with a message for the client, unless every id is the hash of something that it was shown (`listed`, as it is now)
 * and that its file still says (`file`, read again as `now`): an approval is for exactly what was shown.
 */
export function checkIds(ids: string[], listed: string[], file: string, now: string[]): void {
  if (!ids.every((id) => listed.includes(id))) throw new Error("not approved: this is not, or no longer, what waits for approval; list it again");
  if (!ids.every((id) => now.includes(id))) throw new Error(`not approved: ${file} has changed since pure started; start pure again`);
}

export type HookStatus = "runs" | "pending" | "listed";

export interface HookSet {
  defs: HookDef[];
  /** Whether a definition runs now: user hooks do, project hooks once approved, Claude Code ones never. */
  status(def: HookDef): HookStatus;
  /** Approve the pending project hooks; returns how many. */
  approvePending(): number;
  /** What an approval of a project hook is bound to, now; undefined for any other hook. */
  id(def: HookDef): string | undefined;
  /** Approve the project hooks with these ids, all or none. Throws when one has changed since its id was given. */
  approve(ids: string[]): void;
  /** The hooks for the agent: every user and project hook, each checking its approval when it fires. */
  hooks: Hook[];
}

export interface HookSetOptions {
  home: string;
  projectDir: string;
  approvals: HookApprovals;
  /** Run project hooks without approval, for this process only (--trust-hooks). */
  trustProject?: boolean;
  /** Claude Code's stdin fields that pure knows at the time a hook fires (session_id, transcript_path). */
  fields?: () => Record<string, unknown>;
}

/** Turn definitions into the agent's hooks. Project hooks that aren't approved are skipped when they fire. */
export function hookSet(defs: HookDef[], o: HookSetOptions): HookSet {
  const approved = (def: HookDef) => o.trustProject === true || o.approvals.has(o.projectDir, hookHash(def, o.projectDir));
  const status = (def: HookDef): HookStatus => (def.source === "claude" ? "listed" : def.source === "user" || approved(def) ? "runs" : "pending");
  const env = { PURE_PROJECT_DIR: o.projectDir, CLAUDE_PROJECT_DIR: o.projectDir, PURE_HOOK_DEPTH: "1" };
  const count = new Map<string, number>();
  const hooks = defs
    .filter((d) => d.source !== "claude")
    .map((def): Hook => {
      const event: HookEvent = def.event === "SubagentStop" ? "Stop" : def.event;
      const key = `${def.source}:${def.event}`;
      count.set(key, (count.get(key) ?? 0) + 1);
      return {
        name: def.name ?? `${key}#${count.get(key)}`,
        event,
        ...(def.matcher ? { matcher: def.matcher } : {}),
        ...(def.timeout !== undefined ? { timeout: def.timeout } : {}),
        ...(def.onFailure ? { onFailure: def.onFailure } : {}),
        run: (input, signal) => {
          // As in Claude Code: Stop hooks are for the main agent, SubagentStop ones for sub-agents.
          const nested = input.agent.includes("/");
          if (event === "Stop" && nested !== (def.event === "SubagentStop")) return undefined;
          if (def.source === "project" && !approved(def)) return undefined;
          const spec: CommandHookSpec = { command: def.command, cwd: o.projectDir, env, fields: o.fields?.() ?? {} };
          if (def.shell) spec.shell = def.shell;
          return commandHook(spec)(input, signal);
        },
      };
    });
  const id = (def: HookDef) => (def.source === "project" ? hookHash(def, o.projectDir) : undefined);
  const idsOf = (list: HookDef[]) => list.flatMap((d) => id(d) ?? []);
  return {
    defs,
    status,
    hooks,
    id,
    approve(ids) {
      checkIds(ids, idsOf(defs), path.join(o.projectDir, ".pure", "config.json"), idsOf(loadHooks(o.home, o.projectDir)));
      o.approvals.approve(o.projectDir, ids);
    },
    approvePending() {
      const pending = defs.filter((d) => status(d) === "pending").map((d) => hookHash(d, o.projectDir));
      if (pending.length) o.approvals.approve(o.projectDir, pending);
      return pending.length;
    },
  };
}
