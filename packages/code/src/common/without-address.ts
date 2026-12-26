// An endpoint's own words, shown without its address: a host may be private, and a path may hold a token.

/** Shorter parts of a path, such as `v1`, tell nothing and are common words. */
const MIN_PART = 4;
/** The adapters cut long answers to this many characters or more, which can leave the beginning of an address at the end. */
const MAY_BE_CUT = 200;

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** The parts of an address that a text may quote, the longest first. */
function partsOf(address: string): string[] {
  const { host, hostname, pathname } = new URL(address);
  const written = address.replace(/^\w+:\/\//, "").replace(/\/.*$/s, ""); // a host in other letters than ASCII
  const path = pathname.replace(/\/+$/, "");
  const parts = [
    address,
    address.replace(/\/+$/, ""),
    host,
    hostname,
    hostname.replace(/^\[|\]$/g, ""),
    written,
    path,
    ...path.split("/").filter((s) => s.length >= MIN_PART),
  ];
  return [...new Set(parts.flatMap((p) => [p, decoded(p)]))].filter((p) => p.length > 1).sort((a, b) => b.length - a.length);
}

/** Finds a part in any case, and as JSON may write it (`\/`). */
const finds = (part: string) => new RegExp(part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("/", "\\\\?/"), "gi");

/**
 * `text` without the address, its host and its path. Undefined when nothing of the text can be shown: a user name, a
 * password or a query can come back in too many forms to be found.
 */
export function withoutAddress(text: string, address: string): string | undefined {
  if (!URL.canParse(address)) return undefined;
  const { username, password, search } = new URL(address);
  if (username || password || search) return undefined;
  const parts = partsOf(address);
  const said = parts.reduce((t, part) => t.replace(finds(part), "[address]"), text);
  if (text.length < MAY_BE_CUT) return said;
  const end = said.toLowerCase();
  for (const part of parts.map((p) => p.toLowerCase()))
    for (let n = part.length - 1; n >= MIN_PART; n--) if (end.endsWith(part.slice(0, n))) return `${said.slice(0, -n)}[address]`;
  return said;
}
