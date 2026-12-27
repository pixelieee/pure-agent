// Keeps an endpoint's address out of the errors that quote it. The host may be private, and the path may hold a token.

import { inTurn, keyRemover } from "./redact.js";

const ADDRESS_MARK = "[address]";

/** Shorter parts of a path, such as `v1` or `api`, tell nothing. */
const MIN_PART = 4;
/** A part of a path that may be a token or a name: not short, and not letters alone, unless they are too many for a word. */
const isTelling = (part: string): boolean => part.length >= 8 && !/^[a-z]{1,15}$/i.test(part);

/** `text`, and what it says when its %-escapes are resolved. */
function spellings(text: string): string[] {
  try {
    return [text, decodeURIComponent(text)];
  } catch {
    return [text];
  }
}

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Where a name can begin: not in the middle of another, but after an escape of JSON (`\n`) or of an address (`%2F`). */
const BEGINS = String.raw`(?:(?<![\p{L}\p{N}-])|(?<=\\[bfnrt]|\\u[0-9a-f]{4}|%[0-9a-f]{2}))`;
const ENDS = String.raw`(?![\p{L}\p{N}-])`;

/** Finds any of the texts, in any case, and as JSON may write them (`\/`), but no name of which one is only a part. The longest one wins. */
function finder(texts: string[]): RegExp {
  const sources = [...new Set(texts)]
    .sort((a, b) => b.length - a.length)
    .map((text) => (/^[\p{L}\p{N}]/u.test(text) ? BEGINS : "") + escaped(text).replaceAll("/", "\\\\?/") + ENDS);
  return new RegExp(sources.join("|"), "giu");
}

/** Takes the address out of a text. The name of the `model` that was asked for stays where it stands by itself. */
export type AddressRemover = (text: string, model?: string) => string;

/**
 * Puts `[address]` for the base URL, its host and its path wherever they stand, and for a part of the path that may be a
 * token. An ordinary word that is a part of the address too, such as `v1` or the host `model`, stays when it stands alone.
 * A user name, a password and the values of the query are never taken for one.
 */
export function addressRemover(baseURL: string): AddressRemover {
  if (!URL.canParse(baseURL)) return (text) => text;
  const { origin, host, hostname, pathname, username, password, searchParams } = new URL(baseURL);
  const path = pathname.replace(/\/+$/, "");
  const parts = path.split("/").flatMap(spellings);
  const written = baseURL.replace(/^\w+:\/+(?:[^/?#]*@)?/, "").replace(/[/?#].*$/s, ""); // with the letters that are not ASCII
  const isName = !/[.:]/.test(hostname); // such as `localhost`, or `model` in a container's network
  const whole = [baseURL.replace(/\/+$/, ""), origin + path, origin, `//${host}`, `//${written}`];
  if (!isName) whole.push(hostname.replace(/^\[|\]$/g, ""), written.replace(/:\d+$/, ""));
  if (!isName || host !== hostname) whole.push(host, written);
  if (parts.some((part) => part.length >= MIN_PART)) whole.push(...spellings(path));
  const found = finder(whole);
  const [user, pass] = [username, password].map((part) => spellings(part).at(-1)!);
  // Together they are what an endpoint gets, in base64.
  const secrets = [`${user}:${pass}`, username, user, password, pass, ...searchParams.values()].filter((s) => s && s !== ":");
  const hide = inTurn([...new Set([...secrets, ...parts.filter(isTelling)])].map((secret) => keyRemover(secret, ADDRESS_MARK)));
  return (text, model) => {
    const rest = text.replace(found, ADDRESS_MARK);
    if (!model) return hide(rest);
    // Every second part is the model's name.
    return rest
      .split(new RegExp(`(?<![\\w.-])(${escaped(model)})(?![\\w-]|\\.\\w)`))
      .map((part, i) => (i % 2 ? part : hide(part)))
      .join("");
  };
}
