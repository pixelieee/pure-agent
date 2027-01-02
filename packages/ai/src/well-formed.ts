// Text that every model API can read: half a surrogate pair (an emoji cut in two) is not valid Unicode, and hosts
// refuse a request that holds one. It may come from a tool, an MCP server, or a session saved earlier.

const LONE_SURROGATE = /\p{Surrogate}/gu;

/**
 * `value` (JSON data) with each half of a surrogate pair in its strings and keys replaced by U+FFFD. What needs no
 * change is returned as it is, not copied.
 */
export function wellFormed<T>(value: T): T {
  return clean(value) as T;
}

function clean(value: unknown): unknown {
  if (typeof value === "string") return value.replace(LONE_SURROGATE, "\uFFFD");
  if (Array.isArray(value)) {
    const items = value.map(clean);
    return items.some((v, i) => v !== value[i]) ? items : value;
  }
  if (value === null || typeof value !== "object") return value;
  const fields = Object.entries(value);
  const cleaned = fields.map(([k, v]): [string, unknown] => [clean(k) as string, clean(v)]);
  return cleaned.some(([k, v], i) => k !== fields[i]![0] || v !== fields[i]![1]) ? Object.fromEntries(cleaned) : value;
}
