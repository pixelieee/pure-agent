// The declaration of an MCP server as another program may have written it, in pure's words.
import { SERVER_KEYS } from "@pure-agent/mcp";

/** Keys by which other programs give a server fewer tools: those that name the tools it has, and those that name the others. */
const ONLY = /^(?:(?:enabled?|allow(?:ed)?|included?|available)_?)?tools?(?:_?(?:filter|allow_?list|configuration))?$/i;
const NOT = /^(?:(?:disabled?|den(?:y|ied)|block(?:ed)?|excluded?)_?tools?|tools?_?(?:deny|block)_?list)$/i;
/** Keys that keep a server from writing, or away from the rest of the computer. */
const GUARD = /^(?:read_?only|sandbox(?:_?enabled)?)$/i;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether a key that pure does not know would have given the server less. Not one that names all tools, or takes none away. */
function limits(key: string, value: unknown): boolean {
  if (isObject(value) && !Object.keys(value).length) return false;
  const list = Array.isArray(value) ? value : undefined;
  if (ONLY.test(key)) return !(list?.length === 1 && list[0] === "*");
  if (NOT.test(key)) return list?.length !== 0;
  return GUARD.test(key) && value !== false;
}

/** Whether two keys differ in capitals or in one letter at most. */
function nearly(a: string, b: string): boolean {
  const [short, long] = [a.toLowerCase(), b.toLowerCase()].sort((x, y) => x.length - y.length) as [string, string];
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  return short.slice(i) === long.slice(i + 1) || short.slice(i + 1) === long.slice(i + 1);
}

/**
 * `raw` in pure's words: `disabled` is `enabled` the other way round, `isActive` and `active` are the same as it, and what pure
 * does not know is left out, with a word about it to `say`. A key that would have given the server less is a problem instead: without it, it would get more.
 */
export function inOurWords(raw: unknown, say: (what: string) => void): { config: unknown; problems: string[] } {
  if (!isObject(raw)) return { config: raw, problems: [] };
  const problems: string[] = [];
  const { disabled, isActive, active, ...config } = raw;
  // One that is no true or false is refused by its check.
  for (const on of [isActive, active]) if (on !== undefined && on !== true) config.enabled = on;
  if (disabled !== undefined && disabled !== false) config.enabled = disabled === true ? false : disabled;
  if (Array.isArray(config.autoApprove)) {
    say(`"autoApprove" as a list of tools is not known here, ignored: each of its tools asks`);
    delete config.autoApprove;
  }
  for (const [key, value] of Object.entries(config)) {
    if (SERVER_KEYS.has(key)) continue;
    delete config[key];
    const meant = key === "timeout" ? undefined : [...SERVER_KEYS, "disabled"].find((k) => nearly(k, key)); // `timeout` is another program's
    if (meant) problems.push(`"${key}" is not known here; did you mean "${meant}"?`);
    else if (limits(key, value)) problems.push(`"${key}" is not known here, and without it the server could do more than was meant`);
    else say(`"${key}" is not known here, ignored`);
  }
  return { config, problems };
}
