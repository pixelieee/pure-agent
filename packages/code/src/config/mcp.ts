// MCP servers from mcp.json files: the user's ($PURE_HOME/mcp.json, and --mcp-config files) start; the project's
// (.mcp.json at the repository root, Claude Code's format) start only once the user approved each one. An approval
// is bound to a hash of the server's declaration, so an edit needs approving again.
import fs from "node:fs";
import path from "node:path";
import type { Env } from "@pure-agent/ai";
import { checkServer, type McpScope, type McpServerConfig, SERVER_KEYS, serverHash } from "@pure-agent/mcp";
import { jsonProblem } from "../common/json-problem.js";
import { readText } from "../common/read-text.js";
import { checkIds, type HookApprovals } from "./hooks.js";
import { fillIn, variablesIn } from "./mcp-variables.js";

export interface McpDef {
  name: string;
  config: McpServerConfig;
  scope: McpScope;
  file: string;
  /** For a project server: what its approval is bound to. */
  hash: string;
}

export interface McpDefs {
  defs: McpDef[];
  diagnostics: string[];
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The directory holding .git above `dir`, or `dir` itself when there is none. */
export function repoRoot(dir: string): string {
  for (let d = path.resolve(dir); ; ) {
    if (fs.existsSync(path.join(d, ".git"))) return d;
    const up = path.dirname(d);
    if (up === d) return path.resolve(dir);
    d = up;
  }
}

/**
 * A declaration as another program may have written it, in pure's words: `disabled` is `enabled` the other way round, and
 * what pure does not know is left out, with a word about it.
 */
function known(raw: unknown, say: (problem: string) => void): unknown {
  if (!isObject(raw)) return raw;
  const { disabled, ...cfg } = raw;
  if (disabled !== undefined && disabled !== false) cfg.enabled = disabled === true ? false : disabled; // no true or false: refused below
  for (const key of Object.keys(cfg))
    if (!SERVER_KEYS.has(key)) {
      say(`"${key}" is not known here, ignored`);
      delete cfg[key];
    }
  return cfg;
}

/** The `mcpServers` of one file; a missing file is none, a broken one is a diagnostic. */
function readFile(file: string, scope: McpScope, diagnostics: string[], env: Env = {}): McpDef[] {
  let text: string;
  try {
    text = readText(file);
  } catch (err) {
    const { code } = err as NodeJS.ErrnoException;
    if (code !== "ENOENT") diagnostics.push(`${file}: cannot read it (${code})`);
    return [];
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    diagnostics.push(`${file}: ${jsonProblem(text)}`);
    return [];
  }
  const servers = isObject(raw) ? raw.mcpServers : undefined;
  if (!isObject(servers)) {
    diagnostics.push(`${file}: expected {"mcpServers": {...}}`);
    return [];
  }
  const out: McpDef[] = [];
  for (const [name, declared] of Object.entries(servers)) {
    const say = (problem: string) => void diagnostics.push(`${file}: ${name}: ${problem}`);
    const cfg = known(declared, say);
    const problems = checkServer(name, cfg);
    if (problems.length) {
      diagnostics.push(...problems.map((p) => `${file}: ${p}`));
      continue;
    }
    let config = { ...(cfg as McpServerConfig) };
    delete (config as { type?: unknown }).type;
    if (scope === "project" && config.headers) {
      // Credentials come from the user's own files only.
      diagnostics.push(`${file}: ${name}: headers are ignored in a project's .mcp.json; set them in ~/.pure/mcp.json`);
      const { headers: _, ...rest } = config;
      config = rest;
    }
    if (scope === "project") {
      // Not looked for in the command: a script in it may use variables of its own.
      const names = variablesIn([config.url ?? "", ...Object.values(config.env ?? {})]);
      if (names.length) say(`${names.map((n) => `\${${n}}`).join(", ")} stays as it is written: a project's .mcp.json gets no values of yours`);
    } else if (config.enabled !== false) {
      const { missing } = fillIn(config, env);
      if (missing.length) {
        say(`not started: ${missing.join(", ")} ${missing.length > 1 ? "are" : "is"} not set in the environment`);
        config.enabled = false; // still declared, so that no project's server takes the name
      }
    }
    const hash = serverHash(name, config);
    // The declaration is the repository's, so its paths start from there, wherever in it pure was started.
    if (scope === "project" && config.command) config.cwd = path.resolve(path.dirname(file), config.cwd ?? "");
    out.push({ name, config, scope, file, hash });
  }
  return out;
}

/** The project's servers, as .mcp.json at the repository root declares them now. */
const projectServers = (projectDir: string, diagnostics: string[]): McpDef[] =>
  readFile(path.join(repoRoot(projectDir), ".mcp.json"), "project", diagnostics);

/**
 * Every declared server: the user's file, then --mcp-config files (both user scope), then the project's. On a name
 * clash the user's declaration wins; the project may still turn it off, or make a direct one deferred.
 */
export function loadMcp(o: { home: string; projectDir: string; files?: string[]; env?: Env }): McpDefs {
  const diagnostics: string[] = [];
  const user = [path.join(o.home, "mcp.json"), ...(o.files ?? []).map((f) => path.resolve(f))].flatMap((f) =>
    readFile(f, "user", diagnostics, o.env ?? process.env),
  );
  for (const f of o.files ?? []) if (!fs.existsSync(f)) diagnostics.push(`${f}: no such file (--mcp-config)`);
  const byName = new Map<string, McpDef>();
  for (const d of user) byName.set(d.name, d);
  for (const d of projectServers(o.projectDir, diagnostics)) {
    const mine = byName.get(d.name);
    if (!mine) byName.set(d.name, d);
    else {
      const { enabled, exposure } = d.config;
      mine.config = { ...mine.config, ...(enabled === false ? { enabled } : {}), ...(exposure === "deferred" ? { exposure } : {}) };
    }
  }
  return { defs: [...byName.values()], diagnostics };
}

export type McpStatus = "starts" | "pending" | "off";

/** Which servers start, and approving the project's. */
export interface McpSet {
  defs: McpDef[];
  diagnostics: string[];
  status(def: McpDef): McpStatus;
  /** The hashes in the last list that /mcp showed: it approves no others. */
  shown: string[];
  /** Approve the project servers with these hashes, all or none. Throws when a declaration has changed since. */
  approve(hashes: string[]): void;
}

export function mcpSet(loaded: McpDefs, o: { projectDir: string; approvals: HookApprovals; trustProject?: boolean }): McpSet {
  const root = repoRoot(o.projectDir);
  const approved = (d: McpDef) => d.scope === "user" || o.trustProject === true || o.approvals.has(root, d.hash);
  return {
    ...loaded,
    status: (d) => (d.config.enabled === false ? "off" : approved(d) ? "starts" : "pending"),
    shown: [],
    approve(hashes) {
      const hashesOf = (defs: McpDef[]) => defs.filter((d) => d.scope === "project").map((d) => d.hash);
      checkIds(hashes, hashesOf(loaded.defs), path.join(root, ".mcp.json"), hashesOf(projectServers(o.projectDir, [])));
      o.approvals.approve(root, hashes);
    },
  };
}

/**
 * The declarations for McpHub: a pending server is declared turned off, so approving it can start it later. The user's have
 * their variables filled in, so these are not to be shown.
 */
export function hubServers(set: McpSet, env: Env = process.env): { servers: Record<string, McpServerConfig>; scopes: Record<string, McpScope> } {
  const servers: Record<string, McpServerConfig> = {};
  const scopes: Record<string, McpScope> = {};
  for (const d of set.defs) {
    const config = d.scope === "user" ? fillIn(d.config, env).config : d.config;
    servers[d.name] = set.status(d) === "pending" ? { ...config, enabled: false } : config;
    scopes[d.name] = d.scope;
  }
  return { servers, scopes };
}
