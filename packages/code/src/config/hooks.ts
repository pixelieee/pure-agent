// Hooks from settings files, in Claude Code's shape:
//   "hooks": { "PreToolUse": [{ "matcher": "Bash", "hooks": [{ "type": "command", "command": "./check.sh" }] }] }
// User hooks (~/.pure/config.json) run. Project hooks (.pure/config.json) run only once the user approved each
// one: approval is bound to a hash of the hook and of the files it names (hook-scripts.ts), so an edit needs approving again.
// Hooks in .claude/settings.json are listed (/hooks) but never run: a repository written for another tool
// doesn't get to run code here.
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { commandHook, defaultHookShell, HOOK_EVENTS, hookProblem, type CommandHookSpec, type Hook, type HookEvent } from "@pure-agent/core";
import { changeFile } from "../common/change-file.js";
import { readText } from "../common/read-text.js";
import { scriptsOf } from "./hook-scripts.js";
import { isObject, userConfigFile } from "./settings.js";

export { scriptsOf };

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
  /** Written as `"enabled": false`: it does not run. */
  enabled?: false;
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

/**
 * Claude Code's tools that a regular expression names without pure's name for them. It goes by the expression's text; one
 * that leaves tools out (`(?!`) is taken as meant.
 */
function missedTools(matcher: string): string[] {
  if (/^[\w.-]+(\|[\w.-]+)*$/.test(matcher) || /\(\?<?!/.test(matcher)) return [];
  const names = new Set(matcher.replace(/\\./g, " ").match(/\w+/g));
  return Object.keys(TOOL_ALIASES).filter((name) => names.has(name) && !names.has(TOOL_ALIASES[name]!));
}

const EVENTS = new Set<string>([...HOOK_EVENTS, "SubagentStop"]);
const SHELLS = new Set(["sh", "bash", "powershell", "cmd"]);

/** Why a group's matcher can't be used; undefined when it can. */
function matcherProblem(matcher: unknown): string | undefined {
  if (matcher === undefined || matcher === "") return undefined;
  if (typeof matcher !== "string") return "matcher should be a string";
  const pattern = aliasMatcher(matcher);
  try {
    if (!/^[\w.-]+(\|[\w.-]+)*$/.test(pattern) && pattern !== "*") new RegExp(pattern);
  } catch {
    return `matcher "${matcher}" is not a valid regular expression`;
  }
  return undefined;
}

/** Why an entry of a group's "hooks" can't be used; undefined when it can. */
function entryProblem({ type, command, timeout, shell, onFailure, name, enabled }: Record<string, unknown>): string | undefined {
  if (type !== "command") return `only "command" hooks are supported (got ${JSON.stringify(type)})`;
  const okCommand =
    (typeof command === "string" && command.trim() !== "") ||
    (Array.isArray(command) && command.length > 0 && command.every((a) => typeof a === "string"));
  if (!okCommand) return '"command" should be a string or a list of strings';
  if (timeout !== undefined && !(typeof timeout === "number" && timeout >= 1 && timeout <= 600)) return "timeout should be 1 to 600 seconds";
  if (shell !== undefined && !SHELLS.has(shell as string)) return "shell should be sh, bash, powershell or cmd";
  if (onFailure !== undefined && onFailure !== "continue" && onFailure !== "block") return 'onFailure should be "continue" or "block"';
  if (name !== undefined && typeof name !== "string") return "name should be a string";
  if (enabled !== undefined && typeof enabled !== "boolean") return "enabled should be true or false";
  return undefined;
}

/** Why the command of an entry would fail in the shell that it runs in; undefined when nothing tells so. */
const shellProblem = ({ command, shell }: Record<string, unknown>): string | undefined =>
  typeof command === "string" && !shell ? hookProblem(command) : undefined;

const supported = `supported: ${[...EVENTS].join(", ")}`;

/** Why a hook can't be used, in words for the user; undefined when it can. */
export function checkHook(event: unknown, matcher: unknown, entry: Record<string, unknown>): string | undefined {
  if (typeof event !== "string") return `a hook needs an "event" (${supported})`;
  if (!EVENTS.has(event)) return `hook event "${event}" is not supported (${supported})`;
  return matcherProblem(matcher) ?? entryProblem(entry) ?? shellProblem(entry);
}

/** The hooks in one settings object's "hooks" field; what can't be used is reported through `warn`. */
export function parseHooks(raw: unknown, source: HookSource, file: string, warn: (msg: string) => void): HookDef[] {
  if (raw === undefined) return [];
  if (!isObject(raw)) return (warn(`${file}: "hooks" should be an object of events; ignored`), []);
  const out: HookDef[] = [];
  for (const [event, groups] of Object.entries(raw)) {
    if (!EVENTS.has(event)) {
      warn(`${file}: hook event "${event}" is not supported, ignored (${supported})`);
      continue;
    }
    if (!Array.isArray(groups)) {
      warn(`${file}: hooks.${event} should be a list; ignored`);
      continue;
    }
    groups.forEach((group, g) => {
      const where = `${file}: hooks.${event}[${g}]`;
      if (!isObject(group) || !Array.isArray(group.hooks)) return warn(`${where} needs a "hooks" list; ignored`);
      const wrong = matcherProblem(group.matcher);
      if (wrong) return warn(`${where}: ${wrong}; ignored`);
      const matcher = group.matcher ? aliasMatcher(group.matcher as string) : undefined;
      const missed = matcher ? missedTools(matcher) : [];
      const names = [...new Set(missed.map((n) => TOOL_ALIASES[n]))].join(", ");
      if (names) warn(`${where}: matcher "${group.matcher}" does not name ${names}, pure's name for ${missed.join(", ")}`);
      group.hooks.forEach((h, i) => {
        const at = `${where}.hooks[${i}]`;
        if (!isObject(h)) return warn(`${at} should be an object; ignored`);
        const problem = entryProblem(h);
        if (problem) return warn(`${at}: ${problem}; ignored`);
        const fails = shellProblem(h);
        if (fails) warn(`${at} fails instead of running: ${fails}`); // it stays, for its onFailure
        out.push({
          source,
          file,
          event: event as HookDef["event"],
          ...(matcher ? { matcher } : {}),
          command: h.command as string | string[],
          ...(h.shell ? { shell: h.shell as CommandHookSpec["shell"] } : {}),
          ...(h.timeout !== undefined ? { timeout: h.timeout as number } : {}),
          ...(h.onFailure ? { onFailure: h.onFailure as "continue" | "block" } : {}),
          ...(h.name ? { name: h.name as string } : {}),
          ...(h.enabled === false ? { enabled: false } : {}),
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
    ...readHooks(userConfigFile(home), "user", warn),
    ...readHooks(path.join(projectDir, ".pure", "config.json"), "project", warn).filter((def) => {
      try {
        return scriptsOf(def.command, projectDir);
      } catch (err) {
        warn(`${def.file}: a ${def.event} hook is ignored: ${(err as Error).message}`);
        return false;
      }
    }),
    ...readHooks(path.join(projectDir, ".claude", "settings.json"), "claude", () => {}),
  ];
}

/** scriptsOf(), or undefined when there is too much to check. */
function filesOf(command: string | string[], projectDir: string): string[] | undefined {
  try {
    return scriptsOf(command, projectDir);
  } catch {
    return undefined;
  }
}

/**
 * What an approval is bound to: the hook as configured, the shell it runs in, and the content of the files it names. When these can't be told
 * any more, it is another hash each time, which no approval has. `anyLineEnds`: the same whatever the line ends in the files are, to compare
 * two checkouts; no approval has that one.
 */
export function hookHash(def: HookDef, projectDir: string, anyLineEnds = false): string {
  const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
  const read = (file: string) => (anyLineEnds ? fs.readFileSync(file, "latin1").replaceAll("\r\n", "\n") : fs.readFileSync(file));
  const { event, matcher, command, timeout, onFailure, enabled } = def;
  const byDefault = def.shell || typeof command !== "string" ? undefined : defaultHookShell();
  const shell = byDefault ? `default: ${byDefault}` : def.shell; // the one it runs in; named, it runs with fewer checks
  const found = filesOf(command, projectDir);
  if (!found) return randomUUID();
  const files = found.map((file) => {
    try {
      return [path.relative(projectDir, file), sha256(read(file))];
    } catch {
      return [path.relative(projectDir, file)]; // unreadable
    }
  });
  const hook = JSON.stringify({ event, matcher, command, shell, timeout, onFailure, enabled });
  return sha256((anyLineEnds ? "any line ends" : "") + (files.length ? JSON.stringify([hook, files]) : hook));
}

/** Names a hook of the user's own by what it is, on or off; two that are the same have one name, but not one of a project. */
export const ownId = ({ event, matcher, command, shell, timeout, onFailure, name }: HookDef): string =>
  createHash("sha256")
    .update(JSON.stringify({ source: "user", event, matcher, command, shell, timeout, onFailure, name }))
    .digest("hex");

/**
 * Approvals of a project's hooks ($PURE_HOME/hook-approvals.json) or MCP servers (mcp-approvals.json): hashes by
 * project directory, in a file private to the user.
 */
export class HookApprovals {
  constructor(readonly file: string) {}

  has(projectDir: string, hash: string): boolean {
    try {
      return approvedIn(projectsIn(readText(this.file)), projectDir).includes(hash);
    } catch {
      return false;
    }
  }

  approve(projectDir: string, hashes: readonly string[]): void {
    this.change(projectDir, (list) => [...new Set([...list, ...hashes])]);
  }

  /** Take back every approval of this project but these. */
  keep(projectDir: string, hashes: readonly string[]): void {
    this.change(projectDir, (list) => list.filter((hash) => hashes.includes(hash)));
  }

  private change(projectDir: string, change: (list: string[]) => string[]): void {
    changeFile(this.file, (text) => {
      const projects = projectsIn(text);
      const key = projectKey(projectDir);
      const others = Object.entries(projects).filter(([dir]) => projectKey(dir) !== key);
      const all = { ...Object.fromEntries(others), [key]: change(approvedIn(projects, projectDir)) };
      return `${JSON.stringify({ version: 1, projects: all }, null, 2)}\n`;
    });
  }
}

/** The approvals in the file's text, by project; none in one that can't be read as such: approving again is safe. */
function projectsIn(text = ""): Record<string, unknown> {
  try {
    const data: unknown = JSON.parse(text);
    return isObject(data) && isObject(data.projects) ? data.projects : {};
  } catch {
    return {};
  }
}

/** What a project is filed under. Windows takes C:\\x and c:\\X for one directory, so an approval has to as well. */
const projectKey = (dir: string): string => (process.platform === "win32" ? dir.toLowerCase() : dir);

/** A project's approvals, under each spelling of its directory that is in the file. */
function approvedIn(projects: Record<string, unknown>, projectDir: string): string[] {
  const lists = Object.entries(projects).flatMap(([dir, list]) => (projectKey(dir) === projectKey(projectDir) && Array.isArray(list) ? list : []));
  return [...new Set(lists.filter((hash) => typeof hash === "string"))];
}

/**
 * Take back what the user allowed for a project: the approvals of `ids`, and with `trusted`, the hashes that a flag allows
 * for this run without one. Approvals of what is not in `listed` go too: nobody sees them, and an earlier version that comes
 * back (another branch) would run by one. Returns what the flag still allows: of `listed`, what is there now, the rest; so
 * what is edited later waits for approval. Throws when an id is none of `listed`.
 */
export function takeBack(
  o: { projectDir: string; approvals: HookApprovals },
  ids: string[],
  listed: string[],
  trusted: (hash: string) => boolean,
): Set<string> {
  if (!ids.every((id) => listed.includes(id))) throw new Error("not taken back: this is not, or no longer, here; list it again");
  const rest = listed.filter((hash) => !ids.includes(hash));
  o.approvals.keep(o.projectDir, rest);
  return new Set(rest.filter(trusted));
}

/**
 * Throws, with a message for the client, unless every id is the hash of something that it was shown (`listed`, as it is now)
 * and that its file still says (`file`, read again as `now`): an approval is for exactly what was shown. `again` says how to
 * have it read again.
 */
export function checkIds(ids: string[], listed: string[], file: string, now: string[], again = "start pure again"): void {
  if (!ids.every((id) => listed.includes(id))) throw new Error("not approved: this is not, or no longer, what waits for approval; list it again");
  if (!ids.every((id) => now.includes(id))) throw new Error(`not approved: ${file} has changed since pure read it; ${again}`);
}

export type HookStatus = "runs" | "pending" | "listed" | "off";

export interface HookSet {
  defs: HookDef[];
  /** Whether a definition runs now: user hooks do, project hooks once approved, unless they are off; Claude Code ones never. */
  status(def: HookDef): HookStatus;
  /** The ids in the last list that /hooks showed: it approves no others. */
  shown: string[];
  /** The files an approval of this hook covers, relative to the project: an edit to another one is not noticed. */
  covers(def: HookDef): string[];
  /** What names a hook: a project's by what its approval is bound to now, undefined when there is too much to check; Claude Code's has none. */
  id(def: HookDef): string | undefined;
  /** The ids of the project hooks that run now without a saved approval. */
  readonly trusted: readonly string[];
  /** Approve the project hooks with these ids, all or none. Throws when one has changed since its id was given. */
  approve(ids: string[]): void;
  /** The project hooks with these ids do not run any more, until they are approved again. Throws for an id that is not here. */
  revoke(ids: string[]): void;
  /**
   * Go by the user's own hooks as the config.json has them now: one that is gone or off runs no more, a new one is in `hooks`.
   * One that was changed goes on as it was for an agent that has the list from before, so that a guard has no gap. `removed` is
   * the id of one that was taken out: it stops, whatever else has changed in the file.
   */
  refresh(removed?: string): void;
  /** The hooks for the agent: every user and project hook, each checking its approval when it fires. Another list after refresh(). */
  readonly hooks: Hook[];
}

export interface HookSetOptions {
  home: string;
  projectDir: string;
  approvals: HookApprovals;
  /** This pure runs no hooks: refresh() finds none (--no-hooks). */
  none?: boolean;
  /** The project hooks that need no approval in this process: all, however they change (true, --trust-hooks), or those with these ids. */
  trust?: boolean | readonly string[];
  /** Claude Code's stdin fields that pure knows at the time a hook fires (session_id, transcript_path). */
  fields?: () => Record<string, unknown>;
}

/** Turn definitions into the agent's hooks. Project hooks that aren't approved are skipped when they fire. */
export function hookSet(defs: HookDef[], o: HookSetOptions): HookSet {
  let trusted = (hash: string) => o.trust === true || (!!o.trust && o.trust.includes(hash));
  const approved = (def: HookDef) => {
    const hash = hookHash(def, o.projectDir);
    return trusted(hash) || o.approvals.has(o.projectDir, hash);
  };
  const status = (def: HookDef): HookStatus => {
    if (def.source === "claude") return "listed";
    if (def.enabled === false) return "off";
    return def.source === "user" || approved(def) ? "runs" : "pending";
  };
  /** The user's hooks that are not in the file any more, with those that came into it at the same time. */
  const replacedBy = new WeakMap<HookDef, HookDef[]>();
  /** Whether one that an agent was given still runs: it does while a hook that may stand in its place does. */
  const live = (def: HookDef): boolean => status(def) === "runs" && (defs.includes(def) || (replacedBy.get(def) ?? []).some(live));
  const env = { PURE_PROJECT_DIR: o.projectDir, CLAUDE_PROJECT_DIR: o.projectDir, PURE_HOOK_DEPTH: "1" };
  const build = (): Hook[] => {
    const count = new Map<string, number>();
    return defs
      .filter((d) => d.source !== "claude")
      .map((def): Hook => {
        const event: HookEvent = def.event === "SubagentStop" ? "Stop" : def.event;
        const key = `${def.source}:${def.event}`;
        count.set(key, (count.get(key) ?? 0) + 1);
        return {
          name: def.name ?? `${key}#${count.get(key)}`,
          event,
          ...(def.matcher ? { matcher: def.matcher } : {}),
          active: () => live(def),
          ...(def.timeout !== undefined ? { timeout: def.timeout } : {}),
          ...(def.onFailure ? { onFailure: def.onFailure } : {}),
          run: (input, signal) => {
            // As in Claude Code: Stop hooks are for the main agent, SubagentStop ones for sub-agents.
            const nested = input.agent.includes("/");
            if (event === "Stop" && nested !== (def.event === "SubagentStop")) return undefined;
            if (!live(def)) return undefined;
            const spec: CommandHookSpec = { command: def.command, cwd: o.projectDir, env, fields: o.fields?.() ?? {} };
            if (def.shell) spec.shell = def.shell;
            return commandHook(spec)(input, signal);
          },
        };
      });
  };
  let hooks = build();
  const projectId = (def: HookDef) => (def.source === "project" && filesOf(def.command, o.projectDir) ? hookHash(def, o.projectDir) : undefined);
  const idsOf = (list: HookDef[]) => list.flatMap((d) => projectId(d) ?? []);
  return {
    defs,
    status,
    covers: (def) => (filesOf(def.command, o.projectDir) ?? []).map((file) => path.relative(o.projectDir, file)),
    get hooks() {
      return hooks;
    },
    id: (def) => (def.source === "user" ? ownId(def) : projectId(def)),
    shown: [],
    get trusted() {
      return idsOf(defs).filter(trusted);
    },
    approve(ids) {
      checkIds(ids, idsOf(defs), path.join(o.projectDir, ".pure", "config.json"), idsOf(loadHooks(o.home, o.projectDir)));
      o.approvals.approve(o.projectDir, ids);
    },
    revoke(ids) {
      const rest = takeBack(o, ids, idsOf(defs), trusted);
      trusted = (hash) => rest.has(hash);
    },
    refresh(removed) {
      if (o.none) return;
      const before = defs.filter((d) => d.source === "user");
      const fresh: HookDef[] = [];
      const now = readHooks(userConfigFile(o.home), "user", () => {});
      /** The one from before that a hook is: the same object, as the agent of a running task has it. */
      const was = new Map<HookDef, HookDef>();
      // Of two equal hooks, one on and one off, each stays as it is where it can: a pass for those that did not change comes first.
      for (const same of [(a: HookDef, b: HookDef) => (a.enabled === false) === (b.enabled === false), () => true])
        for (const def of now) {
          const i = was.has(def) ? -1 : before.findIndex((d) => ownId(d) === ownId(def) && same(d, def));
          if (i >= 0) was.set(def, before.splice(i, 1)[0]!);
        }
      const own = now.map((now) => {
        const def = was.get(now);
        if (!def) {
          fresh.push(now);
          return now;
        }
        if (now.enabled === false) def.enabled = false;
        else delete def.enabled;
        return def;
      });
      for (const def of before) if (ownId(def) !== removed) replacedBy.set(def, fresh);
      defs.splice(0, defs.length, ...own, ...defs.filter((d) => d.source !== "user"));
      hooks = build();
    },
  };
}
