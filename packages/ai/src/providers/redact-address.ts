// Keeps an endpoint's address out of the errors that quote it. The host may be private, and the path may hold a token.

import { cutFirst, ESCAPE, inTurn, keyRemover, NAME_CHARS } from "./redact.js";

const ADDRESS_MARK = "[address]";

/** Shorter parts of a path, such as `v1` or `api`, tell nothing. */
const MIN_PART = 4;
/** A part of a path that may be a token or a name: not short, and not letters alone, unless they are too many for a word. */
const isTelling = (part: string): boolean => part.length >= 8 && !/^[a-z]{1,15}$/i.test(part);

/** What a part of an address says when its %-escapes are resolved. */
function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return part;
  }
}

/** The ways to write a part of an address: as it is, resolved, and escaped, with the escapes in capitals or not. */
function spellings(part: string): string[] {
  const plain = decoded(part);
  const escapes = (change: (found: string) => string) => (text: string) => text.replace(/%[0-9a-f]{2}/gi, change);
  const lower = escapes((e) => e.toLowerCase());
  const upper = escapes((e) => e.toUpperCase());
  return [...new Set([part, plain, encodeURIComponent(plain)].flatMap((text) => [text, lower(text), upper(text)]))];
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Where a name can begin: not in the middle of another, but after an escape. */
const BEGINS = `(?:(?<![${NAME_CHARS}-])|(?<=${ESCAPE}))`;
const ENDS = `(?![${NAME_CHARS}-])`;

/** Finds any of the texts, in any case, and as JSON may write them (`\/`), but no name of which one is only a part. The longest one wins. */
function finder(texts: string[]): RegExp {
  const sources = [...new Set(texts)]
    .sort((a, b) => b.length - a.length)
    .map((text) => (/^[\p{L}\p{N}]/u.test(text) ? BEGINS : "") + escaped(text).replaceAll("/", "\\\\?/") + ENDS);
  return new RegExp(sources.join("|"), "giu");
}

/** Cuts the text at each place where `name` stands by itself, so that every second piece is the name. */
function aroundName(text: string, name: string): string[] {
  const pieces: string[] = [];
  let from = 0;
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + name.length)) {
    const end = at + name.length;
    if (/[\w.-]/.test(text.charAt(at - 1)) || /^(?:[\w-]|\.\w)/.test(text.slice(end, end + 2))) continue;
    pieces.push(text.slice(from, at), name);
    from = end;
  }
  return [...pieces, text.slice(from)];
}

/** Takes the address out of a text. The name of the `model` that was asked for stays where it stands by itself. */
export type AddressRemover = (text: string, model?: string) => string;

/**
 * Puts `[address]` for the base URL, its host and its path wherever they stand, and for a part of the path that may be a
 * token. An ordinary word that is a part of the address too, such as `v1` or the host `model`, stays when it stands alone.
 * A user name, a password and the values of the query are never taken for one. A very long text is cut.
 */
export function addressRemover(baseURL: string): AddressRemover {
  if (!URL.canParse(baseURL)) return (text) => text;
  const { origin, host, hostname, pathname, username, password, search, searchParams } = new URL(baseURL);
  const path = pathname.replace(/\/+$/, "");
  const parts = path.split("/").flatMap(spellings);
  const written = baseURL.replace(/^\w+:\/+(?:[^/?#]*@)?/, "").replace(/[/?#].*$/s, ""); // with the letters that are not ASCII
  const isName = !/[.:]/.test(hostname); // such as `localhost`, or `model` in a container's network
  const whole = [baseURL.replace(/\/+$/, ""), origin + path, origin, `//${host}`, `//${written}`];
  if (!isName) whole.push(hostname.replace(/^\[|\]$/g, ""), written.replace(/:\d+$/, ""));
  if (!isName || host !== hostname) whole.push(host, written);
  if (parts.some((part) => part.length >= MIN_PART)) whole.push(...spellings(path));
  const found = finder(whole);
  // Together, a user name and a password are what an endpoint gets, in base64.
  const user = username || password ? [`${decoded(username)}:${decoded(password)}`] : [];
  const inQuery = [...search.matchAll(/=([^&]*)/g)].map((m) => m[1]!);
  const secrets = [...user, ...[username, password, ...inQuery, ...searchParams.values()].flatMap(spellings)].filter(Boolean);
  const telling = parts.filter(isTelling);
  const remover = (texts: string[]) => inTurn([...new Set(texts)].map((t) => keyRemover(t, ADDRESS_MARK)));
  const [hideSecrets, hideParts] = [remover(secrets), remover(telling)];
  const longest = Math.max(0, ...[...secrets, ...telling].map((t) => t.length));
  return (text, model) =>
    cutFirst(longest, (start) => {
      const rest = hideSecrets(start);
      if (!model || hideParts(model) === model) return hideParts(rest);
      return aroundName(rest, model)
        .map((piece, i) => (i % 2 ? piece : hideParts(piece)))
        .join("");
    })(text.replace(found, ADDRESS_MARK));
}
