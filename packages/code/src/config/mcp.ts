// MCP servers from mcp.json files: the user's ($PURE_HOME/mcp.json, and --mcp-config files) start; the project's
// (.mcp.json at the repository root, Claude Code's format) start only once the user approved each one. An approval
// is bound to a hash of the server's declaration, so an edit needs approving again.
import fs from "node:fs";
import path from "node:path";
import type { Env } from "@pure-agent/ai";
import { checkServer, type McpScope, type McpServerConfig, serverHash } from "@pure-agent/mcp";
import { versionIn } from "../common/change-file.js";
import { jsonProblem } from "../common/json-problem.js";
import { repoRoot } from "../common/repo-root.js";
import { readText } from "../common/read-text.js";
import { checkIds, type HookApprovals, takeBack } from "./hooks.js";
import { inOurWords } from "./mcp-foreign.js";
import { fillIn, variablesIn } from "./mcp-variables.js";

export interface McpDef {
  name: string;
  /** What counts here: a project may turn off a server of the user's, or make it deferred. */
  config: McpServerConfig;
  /** The declaration as its file has it, with the names of variables and not their values. */
  declared: McpServerConfig;
  scope: McpScope;
  file: string;
  /** For a project server: what its approval is bound to. */
  hash: string;
  /** For a server of the user's that can't be started as it is declared: why. It is turned off. */
  why?: string;
}

export interface McpDefs {
  defs: McpDef[];
  diagnostics: string[];
  /** The user's mcp.json as it was read (see versionOf); null when there is none. */
  version: string | null;
}

/** The user's own servers. */
export const userMcpFile = (home: string): string => path.join(home, "mcp.json");

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A server of the user's that is not started, for these problems. It keeps its name, so that no project's server takes it. */
function refused(name: string, entry: unknown, file: string, problems: string[]): McpDef[] {
  if (checkServer(name, { command: "x" }).length) return []; // no name that a server can have
  const { command, url } = isObject(entry) ? entry : {};
  const declared: McpServerConfig = typeof url === "string" ? { url } : { command: typeof command === "string" ? command : "" };
  const config = { ...declared, enabled: false };
  return [{ name, config, declared, scope: "user", file, hash: serverHash(name, config), why: problems.join("; ") }];
}

/** What is wrong with a declaration in pure's words, with its variables filled in for one of the user's. */
export function problemsIn(name: string, config: unknown, scope: McpScope, env: Env): string[] {
  const filled = scope === "user" && isObject(config) ? fillIn(config, env) : { config, problems: [] };
  // An address that could not be filled in is not looked at any closer.
  const read = filled.problems.length
    ? { ...(filled.config as object), ...(isObject(config) && config.url ? { url: "http://unknown" } : {}) }
    : filled.config;
  return [
    ...(isObject(config) && config.enabled !== false ? filled.problems : []),
    ...checkServer(name, read).map((p) => (p.startsWith(`${name}: `) ? p.slice(name.length + 2) : p)),
  ];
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
  for (const [name, entry] of Object.entries(servers)) {
    const say = (problem: string) => void diagnostics.push(`${file}: ${name}: ${problem}`);
    const { config: cfg, problems } = inOurWords(entry, say);
    problems.push(...problemsIn(name, cfg, scope, env));
    if (problems.length) {
      say(`not started: ${problems.join("; ")}`);
      if (scope === "user") out.push(...refused(name, entry, file, problems));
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
    if (scope === "project" && config.askInPlan) {
      // What plan mode lets through is for the user to say, and approving a server does not say it.
      say("askInPlan is ignored in a project's .mcp.json; set it in ~/.pure/mcp.json");
      const { askInPlan: _, ...rest } = config;
      config = rest;
    }
    if (scope === "project") {
      // Not looked for in the command: a script in it may use variables of its own.
      const names = variablesIn([config.url ?? "", ...Object.values(config.env ?? {})]);
      if (names.length) say(`${names.map((n) => `\${${n}}`).join(", ")} stays as it is written: a project's .mcp.json gets no values of yours`);
    }
    const hash = serverHash(name, config);
    const declared = config;
    // The declaration is the repository's, so its paths start from there, wherever in it pure was started.
    if (scope === "project" && config.command) config = { ...config, cwd: path.resolve(path.dirname(file), config.cwd ?? "") };
    out.push({ name, config, declared, scope, file, hash });
  }
  return out;
}

/** The project's servers, as .mcp.json at the repository root declares them now. */
const projectServers = (projectDir: string, diagnostics: string[]): McpDef[] =>
  readFile(path.join(repoRoot(projectDir), ".mcp.json"), "project", diagnostics);

/**
 * Every declared server: the user's file, then --mcp-config files (both user scope), then the project's. On a name
 * clash the user's declaration wins; the project may still turn it off, or make a direct one deferred. `off`: none of them.
 */
export function loadMcp(o: { home: string; projectDir: string; files?: string[]; env?: Env; off?: boolean }): McpDefs {
  const version = versionIn(userMcpFile(o.home)); // first: when the file changes meanwhile, this is too old, never too new
  if (o.off) return { defs: [], diagnostics: [], version };
  const diagnostics: string[] = [];
  const user = [userMcpFile(o.home), ...(o.files ?? []).map((f) => path.resolve(f))].flatMap((f) =>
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
  return { defs: [...byName.values()], diagnostics, version };
}

export type McpStatus = "starts" | "pending" | "off";

/** Which servers start, and approving the project's. */
export interface McpSet extends McpDefs {
  status(def: McpDef): McpStatus;
  /** The hashes in the last list that /mcp showed: it approves no others. */
  shown: string[];
  /** The hashes of the project servers that run without a saved approval. */
  readonly trusted: readonly string[];
  /** Approve the project servers with these hashes, all or none. Throws when a declaration has changed since. */
  approve(hashes: string[]): void;
  /** The project servers with these hashes do not start any more, until they are approved again. Throws for one that is not here. */
  revoke(hashes: string[]): void;
  /** Go by these declarations from now on. None of them counts as shown. */
  replace(loaded: McpDefs): void;
}

/** `trust`: the project's servers that need no approval, all that are declared now (true) or those with these hashes. */
export function mcpSet(loaded: McpDefs, o: { projectDir: string; approvals: HookApprovals; trust?: boolean | readonly string[] }): McpSet {
  const root = repoRoot(o.projectDir);
  const hashesOf = (defs: McpDef[]) => defs.filter((d) => d.scope === "project").map((d) => d.hash);
  // --trust-project-mcp is for what was there when the user started pure, not for what somebody writes there later.
  let trusted = new Set(o.trust === true ? hashesOf(loaded.defs) : o.trust || []);
  const approved = (d: McpDef) => d.scope === "user" || trusted.has(d.hash) || o.approvals.has(root, d.hash);
  const set: McpSet = {
    ...loaded,
    status: (d) => (d.config.enabled === false ? "off" : approved(d) ? "starts" : "pending"),
    shown: [],
    get trusted() {
      return [...trusted];
    },
    approve(hashes) {
      const now = hashesOf(projectServers(o.projectDir, []));
      checkIds(hashes, hashesOf(set.defs), path.join(root, ".mcp.json"), now, "reload the servers and look at them again");
      o.approvals.approve(root, hashes);
    },
    revoke(hashes) {
      trusted = takeBack({ projectDir: root, approvals: o.approvals }, hashes, hashesOf(set.defs), (hash) => trusted.has(hash));
    },
    replace: (next) => void Object.assign(set, next, { shown: [] }),
  };
  return set;
}

/**
 * The declarations for McpHub: a pending server is declared turned off, so approving it can start it later. The user's have
 * their variables filled in, so these are not to be shown; `secrets` has the values, by server and variable. One that can't be
 * started as it is declared is left out.
 */
export function hubServers(
  set: McpSet,
  env: Env = process.env,
): { servers: Record<string, McpServerConfig>; scopes: Record<string, McpScope>; secrets: Record<string, Record<string, string>> } {
  const servers: Record<string, McpServerConfig> = {};
  const scopes: Record<string, McpScope> = {};
  const secrets: Record<string, Record<string, string>> = {};
  for (const d of set.defs) {
    const { config, problems, values } = d.scope === "user" ? fillIn(d.config, env) : { config: d.config, problems: [], values: {} };
    if (d.why || problems.length) continue;
    servers[d.name] = set.status(d) === "pending" ? { ...config, enabled: false } : config;
    scopes[d.name] = d.scope;
    secrets[d.name] = values;
  }
  return { servers, scopes, secrets };
}
