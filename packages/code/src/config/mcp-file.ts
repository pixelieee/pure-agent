// Changing the user's own mcp.json: adding a server, changing or removing one. A project's .mcp.json is never written.
import { changeJson } from "../common/change-file.js";
import { problemsIn, userMcpFile } from "./mcp.js";
import { inOurWords } from "./mcp-foreign.js";
import { isObject } from "./settings.js";

/** `was` with the fields of `patch`: null removes one, and an object changes the fields it names (RFC 7396). */
function patched(was: unknown, patch: Record<string, unknown>): Record<string, unknown> {
  const out = new Map(isObject(was) ? Object.entries(was) : []);
  for (const [name, value] of Object.entries(patch)) {
    if (value === null) out.delete(name);
    else out.set(name, isObject(value) ? patched(out.get(name), value) : value);
  }
  return Object.fromEntries(out);
}

const serversIn = (file: string, raw: Record<string, unknown>): Record<string, unknown> => {
  const { mcpServers = {} } = raw;
  if (!isObject(mcpServers)) throw new Error(`"mcpServers" in ${file} is not an object; nothing was saved: fix it, then try again`);
  return mcpServers;
};

/** Keys by which other programs turn a server on and off: they would still count beside `enabled`. */
const SWITCHES = ["disabled", "isActive", "active"];

/** What is wrong with an entry as it would be saved. What the client gives has to be in pure's words; what was there need not. */
function problemsOf(name: string, next: Record<string, unknown>, patch: Record<string, unknown>): string[] {
  const given = Object.fromEntries(Object.entries(next).filter(([key]) => Object.hasOwn(patch, key)));
  const kept = Object.fromEntries(Object.entries(next).filter(([key]) => !Object.hasOwn(patch, key)));
  const { config, problems } = inOurWords(kept, () => {});
  return [...problems, ...problemsIn(name, { ...(config as object), ...given }, "user", process.env)];
}

const originOf = (url: unknown): string | undefined => (typeof url === "string" && URL.canParse(url) ? new URL(url).origin : undefined);

/**
 * Throws when headers that nobody gave again would go to another address than the one they were given for: they are keys,
 * mostly, and the list of servers has only their names.
 */
function checkHeaders(was: unknown, next: Record<string, unknown>, patch: Record<string, unknown>): void {
  if (!isObject(next.headers) || next.url === undefined) return;
  if (isObject(was) && was.url === next.url) return;
  if (isObject(was) && originOf(was.url) !== undefined && originOf(was.url) === originOf(next.url)) return;
  const given = isObject(patch.headers) ? patch.headers : {};
  const kept = Object.keys(next.headers).filter((name) => !Object.hasOwn(given, name));
  if (kept.length) throw new Error(`another "url" needs its headers again, or null for one it does not take: ${kept.join(", ")}`);
}

/**
 * Add a server to the user's mcp.json, or change the fields that `patch` has: null removes one, and `env`, `headers` and
 * `timeouts` are changed by name. The rest of the file stays as it is. Throws, and writes nothing, when the server could not
 * be used, the file is broken, or `version` is given and is no longer the file's (see changeFile).
 */
export function saveServer(home: string, name: string, patch: Record<string, unknown>, version?: string | null): void {
  const file = userMcpFile(home);
  changeJson(
    file,
    (raw) => {
      const servers = serversIn(file, raw);
      const was = Object.hasOwn(servers, name) ? servers[name] : undefined;
      const next = patched(was, patch);
      if (Object.hasOwn(patch, "enabled")) for (const key of SWITCHES) if (!Object.hasOwn(patch, key)) delete next[key];
      const problems = problemsOf(name, next, patch);
      if (problems.length) throw new Error(`not saved: ${problems.map((p) => (p.startsWith("server name ") ? p : `${name}: ${p}`)).join("; ")}`);
      checkHeaders(was, next, patch);
      return { ...raw, mcpServers: { ...servers, [name]: next } };
    },
    version,
  );
}

/** Take a server out of the user's mcp.json, also one that pure can't use. Throws when it is not in there, or as saveServer does. */
export function removeServer(home: string, name: string, version?: string | null): void {
  const file = userMcpFile(home);
  changeJson(
    file,
    (raw) => {
      const servers = serversIn(file, raw);
      if (!Object.hasOwn(servers, name)) throw new Error(`no MCP server named "${name}" in ${file}`);
      const { [name]: _, ...mcpServers } = servers;
      return { ...raw, mcpServers };
    },
    version,
  );
}
