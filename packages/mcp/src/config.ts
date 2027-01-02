// A server's declaration (the shape of an `mcpServers` entry in mcp.json), its checks, and the names its tools get.
import { createHash } from "node:crypto";

/** One MCP server: a command to run (stdio) or a URL (streamable HTTP). */
export interface McpServerConfig {
  /** stdio: the program and its arguments, run in `cwd` with the filtered environment plus `env`. */
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Streamable HTTP: the endpoint, and headers sent with every request. */
  url?: string;
  headers?: Record<string, string>;
  /**
   * The protocol era. "auto" (default): stdio tries the 2025 handshake first, then the 2026-07-28 probe; HTTP
   * probes first, then falls back to the 2025 handshake. "legacy" or "2026-07-28" pins one.
   */
  protocol?: "auto" | "legacy" | "2026-07-28";
  /** false: declared but not started. Default true. */
  enabled?: boolean;
  /** "deferred" (default): reached through tool_search/tool_call. "direct": declared to the model, if connected in time. */
  exposure?: "deferred" | "direct";
  /** Tools that run without approval: "readOnly" for those the server marks read-only, "all", or "none" (default). */
  autoApprove?: "none" | "readOnly" | "all";
  /**
   * Tools, by the names that the server gives them, that an agent which only plans may ask the user to run, where it is refused
   * all others that need approval. It approves nothing. Counts for a server of the user's only (see McpScope).
   */
  askInPlan?: string[];
  /** Per phase, in seconds, 1 to 3,600. Defaults: connect 30, list 30, call 300 (reset by progress, at most 3,600). */
  timeouts?: { connectSec?: number; listSec?: number; callSec?: number };
}

/** Where a declaration came from. A project's servers have execution-altering variables removed from `env`. */
export type McpScope = "user" | "project";

const SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
/** Every key that a declaration may have. */
export const SERVER_KEYS: ReadonlySet<string> = new Set([
  "command",
  "args",
  "env",
  "cwd",
  "url",
  "headers",
  "protocol",
  "enabled",
  "exposure",
  "autoApprove",
  "askInPlan",
  "timeouts",
  "type",
]);
/** `type`, by the names that it has in the files of different programs. */
const TYPES: readonly unknown[] = [undefined, "stdio", "http", "streamable-http", "streamableHttp"];
const strings = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string");
const stringMap = (v: unknown) => typeof v === "object" && v !== null && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string");

/** Problems with a declaration read from a file, as messages; empty when it is usable. */
export function checkServer(name: string, cfg: unknown): string[] {
  const out: string[] = [];
  if (!SERVER_NAME.test(name) || name.includes("__") || name.endsWith("_"))
    out.push(`server name "${name}": use 1 to 32 letters, digits, "_" or "-", starting with a letter or digit, with no "__" and no trailing "_"`);
  if (typeof cfg !== "object" || cfg === null || Array.isArray(cfg)) return [...out, `${name}: expected an object`];
  const c = cfg as Record<string, unknown>;
  for (const k of Object.keys(c)) if (!SERVER_KEYS.has(k)) out.push(`${name}: unknown key "${k}"`);
  if (!TYPES.includes(c.type)) out.push(`${name}: type "${String(c.type)}" is not supported (stdio or http; SSE is not)`);
  if ((c.command === undefined) === (c.url === undefined)) out.push(`${name}: set either "command" (stdio) or "url" (HTTP)`);
  if (c.command !== undefined && (typeof c.command !== "string" || !c.command)) out.push(`${name}: "command" must be a string`);
  if (c.url !== undefined && (typeof c.url !== "string" || !/^https?:\/\//.test(c.url))) out.push(`${name}: "url" must be an http(s) URL`);
  if (c.args !== undefined && !strings(c.args)) out.push(`${name}: "args" must be a list of strings`);
  for (const k of ["env", "headers"]) if (c[k] !== undefined && !stringMap(c[k])) out.push(`${name}: "${k}" must map names to strings`);
  if (stringMap(c.env) && Object.keys(c.env as object).some((k) => !k || /[=\0]/.test(k)))
    out.push(`${name}: a name in "env" is empty or has a "=" in it`);
  if (c.cwd !== undefined && typeof c.cwd !== "string") out.push(`${name}: "cwd" must be a string`);
  if (c.protocol !== undefined && !["auto", "legacy", "2026-07-28"].includes(c.protocol as string))
    out.push(`${name}: "protocol" is "auto", "legacy" or "2026-07-28"`);
  if (c.enabled !== undefined && typeof c.enabled !== "boolean") out.push(`${name}: "enabled" must be true or false`);
  if (c.exposure !== undefined && c.exposure !== "deferred" && c.exposure !== "direct") out.push(`${name}: "exposure" is "deferred" or "direct"`);
  if (c.autoApprove !== undefined && !["none", "readOnly", "all"].includes(c.autoApprove as string))
    out.push(`${name}: "autoApprove" is "none", "readOnly" or "all"`);
  if (c.askInPlan !== undefined && !strings(c.askInPlan)) out.push(`${name}: "askInPlan" must be a list of tool names`);
  if (c.timeouts !== undefined) {
    const t = c.timeouts as Record<string, unknown>;
    if (
      typeof t !== "object" ||
      t === null ||
      Object.entries(t).some(([k, v]) => !["connectSec", "listSec", "callSec"].includes(k) || typeof v !== "number")
    )
      out.push(`${name}: "timeouts" takes connectSec, listSec and callSec, in seconds`);
  }
  return out;
}

/** Seconds from a declaration, clamped to 1 to 3,600, in milliseconds. */
export const seconds = (v: number | undefined, fallback: number) => 1000 * Math.min(3600, Math.max(1, Number.isFinite(v) ? v! : fallback));

/** What the names of a server's tools start with. No other server's do: a name has no "__" in it, and no "_" at its end. */
export const toolPrefix = (server: string): string => `mcp__${server}__`;

/** Longest tool name the model sees: OpenAI's limit. */
export const MAX_TOOL_NAME = 64;

/**
 * The name the model, the log, hooks and permissions see: `mcp__<server>__<tool>`, characters outside
 * [A-Za-z0-9_-] replaced by "_". Over 64 characters, or already in `taken`, it is cut and given "_" and 8 hex
 * digits of a hash of the server and tool names, so the same tool always gets the same name.
 */
export function mcpToolName(server: string, tool: string, taken?: ReadonlySet<string>): string {
  const name = `${toolPrefix(server)}${tool.replace(/[^A-Za-z0-9_-]/g, "_")}`;
  if (name.length <= MAX_TOOL_NAME && !taken?.has(name)) return name;
  const hash = createHash("sha256").update(`${server}\0${tool}`).digest("hex").slice(0, 8);
  return `${name.slice(0, MAX_TOOL_NAME - 9)}_${hash}`;
}

/** The sha256 of a declaration with its keys sorted: what an approval of a project server is bound to. */
export function serverHash(name: string, cfg: McpServerConfig): string {
  const canon = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(canon)
      : typeof v === "object" && v !== null
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, canon((v as Record<string, unknown>)[k])]),
          )
        : v;
  return createHash("sha256")
    .update(JSON.stringify([name, canon(cfg)]))
    .digest("hex");
}
