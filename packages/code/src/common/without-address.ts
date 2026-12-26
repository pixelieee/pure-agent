// An endpoint's own words, shown without its address: a host may be private, and a path may hold a token.

/** Shorter parts of a path, such as `v1`, tell nothing and are common words. */
const MIN_PART = 4;
/** As many characters in a row are taken for a piece of a part, such as a token that was shortened. */
const PIECE = 8;
/** The adapters cut long answers to this many characters or more, which can leave the beginning of an address at the end. */
const MAY_BE_CUT = 200;

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** Only letters: it may stand in the text as a word. */
const isWord = (part: string) => /^[a-z]+$/i.test(part);

/** The parts of an address that a text may quote, the longest first. */
function partsOf(address: string): string[] {
  const { host, hostname, port, pathname } = new URL(address);
  const written = address.replace(/^\w+:\/\//, "").replace(/\/.*$/s, ""); // a host in other letters than ASCII
  const path = pathname.replace(/\/+$/, "");
  const labels = /[a-z]$/i.test(hostname) ? hostname.split(".") : []; // not of an IP address
  const domains = labels.slice(1, -1).map((_, i) => labels.slice(i + 1).join("."));
  const parts = [
    address,
    address.replace(/\/+$/, ""),
    host,
    hostname,
    hostname.replace(/^\[|\]$/g, ""),
    written,
    path,
    ...domains,
    ...(port.length >= MIN_PART ? [port] : []),
    ...path
      .split("/")
      .flatMap((s) => [s, ...s.split(/[;=,&]/)])
      .filter((s) => s.length >= MIN_PART),
  ];
  // A host such as `model` is one only where it stands as an address (see withoutAddress).
  const all = isWord(hostname) ? [...parts.filter((p) => p.toLowerCase() !== hostname), `//${hostname}`] : parts;
  return [...new Set(all.flatMap((p) => [p, decoded(p)]))].filter((p) => p.length > 1).sort((a, b) => b.length - a.length);
}

/** Finds a part in any case, and as JSON may write it (`\/`); a word or a number only as a whole one. */
function finds(part: string): RegExp {
  const source = part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("/", "\\\\?/");
  return new RegExp(isWord(part) || /^\d+$/.test(part) ? `\\b${source}\\b` : source, "gi");
}

/** `text` without the pieces of a part. */
function withoutPieces(text: string, part: string): string {
  const [low, all] = [text.toLowerCase(), part.toLowerCase()];
  let out = "";
  let from = 0;
  for (let i = 0; i + PIECE <= text.length; i++) {
    if (!all.includes(low.slice(i, i + PIECE))) continue;
    let end = i + PIECE;
    while (end < text.length && all.includes(low.slice(i, end + 1))) end++;
    out += `${text.slice(from, i)}[address]`;
    from = end;
    i = end - 1;
  }
  return out + text.slice(from);
}

/**
 * `text` without the address, its host and its path. Undefined when nothing of the text can be shown: a user name, a
 * password or a query can come back in too many forms to be found.
 */
export function withoutAddress(text: string, address: string): string | undefined {
  if (!URL.canParse(address)) return undefined;
  const { username, password, search, hostname } = new URL(address);
  if (username || password || search) return undefined;
  const parts = partsOf(address);
  // The system's own words name a host after the code: "getaddrinfo ENOTFOUND model".
  const known = isWord(hostname) ? text.replace(new RegExp(`\\b(E[A-Z_]{4,}) ${hostname}\\b`, "gi"), "$1 [address]") : text;
  const whole = parts.reduce((t, part) => t.replace(finds(part), "[address]"), known);
  const said = parts.filter((part) => part.length > PIECE && !isWord(part)).reduce(withoutPieces, whole);
  if (text.length < MAY_BE_CUT) return said;
  const end = said.toLowerCase();
  for (const part of parts.map((p) => p.toLowerCase()))
    for (let n = part.length - 1; n >= MIN_PART; n--) if (end.endsWith(part.slice(0, n))) return `${said.slice(0, -n)}[address]`;
  return said;
}
