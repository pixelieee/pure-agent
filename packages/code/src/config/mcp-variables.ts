// Variables in the declarations of MCP servers: `${NAME}`, as in Claude Code's files, stands for the value of an environment
// variable, so that a key need not stand in mcp.json. Only the user's own files are filled in: a project's could pass the
// user's keys to its server.
import type { Env } from "@pure-agent/ai";
import type { McpServerConfig } from "@pure-agent/mcp";

/** `${NAME}`, `${NAME:-default}`, and Cursor's `${env:NAME}`. */
const VARIABLE = /\$\{(?:env:)?([A-Za-z_]\w*)(?::-([^}]*))?\}/g;

/** The names that these texts have a `${NAME}` for. */
export const variablesIn = (texts: readonly string[]): string[] => [
  ...new Set(texts.flatMap((text) => [...text.matchAll(VARIABLE)].map((m) => m[1]!))),
];

/** A declaration with its variables filled in, but for those in `missing`: they are not set and have no default. */
export function fillIn(config: McpServerConfig, env: Env): { config: McpServerConfig; missing: string[] } {
  const missing = new Set<string>();
  // An empty variable counts as not set, as in a shell's `:-`.
  const text = (s: string) =>
    s.replace(VARIABLE, (written, name: string, fallback?: string) => env[name] || (fallback ?? (missing.add(name), written)));
  const map = (values: Record<string, string>) => Object.fromEntries(Object.entries(values).map(([k, v]) => [k, text(v)]));
  const { command, args, env: vars, url, headers } = config;
  const filled = {
    ...config,
    ...(command !== undefined ? { command: text(command) } : {}),
    ...(args ? { args: args.map(text) } : {}),
    ...(vars ? { env: map(vars) } : {}),
    ...(url !== undefined ? { url: text(url) } : {}),
    ...(headers ? { headers: map(headers) } : {}),
  };
  return { config: filled, missing: [...missing] };
}
