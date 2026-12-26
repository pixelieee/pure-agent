// The declaration of an MCP server as another program may have written it, in pure's words.
import { SERVER_KEYS } from "@pure-agent/mcp";

/** Keys by which other programs give a server fewer tools. */
const LIMITS = /^(?:(?:enabled?|disabled?|allow(?:ed)?|den(?:y|ied)|block(?:ed)?|excluded?|included?)_?)?tools?$/i;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether two keys differ in capitals or in one letter at most. */
function nearly(a: string, b: string): boolean {
  const [short, long] = [a.toLowerCase(), b.toLowerCase()].sort((x, y) => x.length - y.length) as [string, string];
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  return short.slice(i) === long.slice(i + 1) || short.slice(i + 1) === long.slice(i + 1);
}

/**
 * `raw` in pure's words: `disabled` is `enabled` the other way round, and what pure does not know is left out, with a word
 * about it to `say`. A key that would have given the server less is a problem instead: without it, it would get more.
 */
export function inOurWords(raw: unknown, say: (what: string) => void): { config: unknown; problems: string[] } {
  if (!isObject(raw)) return { config: raw, problems: [] };
  const problems: string[] = [];
  const { disabled, ...config } = raw;
  if (disabled !== undefined && disabled !== false) config.enabled = disabled === true ? false : disabled; // no true or false: refused by its check
  if (Array.isArray(config.autoApprove)) {
    say(`"autoApprove" as a list of tools is not known here, ignored: each of its tools asks`);
    delete config.autoApprove;
  }
  for (const [key, value] of Object.entries(config)) {
    if (SERVER_KEYS.has(key)) continue;
    delete config[key];
    const meant = key === "timeout" ? undefined : [...SERVER_KEYS, "disabled"].find((k) => nearly(k, key)); // `timeout` is another program's
    const every = Array.isArray(value) && value.length === 1 && value[0] === "*";
    if (meant) problems.push(`"${key}" is not known here; did you mean "${meant}"?`);
    else if (LIMITS.test(key) && !every) problems.push(`"${key}" is not known here, and without it the server would have more tools than was meant`);
    else say(`"${key}" is not known here, ignored`);
  }
  return { config, problems };
}
