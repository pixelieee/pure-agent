// Keeps an endpoint's address out of the errors that quote it. The host may be private, and the path may hold a token.

import { inTurn, keyRemover, type Clean } from "./redact.js";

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

/** Finds any of the texts, in any case, and as JSON may write them (`\/`). The longest one wins. */
function finder(texts: string[]): RegExp {
  const sources = [...new Set(texts)]
    .sort((a, b) => b.length - a.length)
    .map((text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("/", "\\\\?/"));
  return new RegExp(sources.join("|"), "gi");
}

/**
 * Puts `[address]` for the base URL, its host and its path wherever they stand, and for a part of the path that may be a
 * token. An ordinary word that is a part of the address too, such as `v1` or the host `model`, stays when it stands alone.
 */
export function addressRemover(baseURL: string): Clean {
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
  const secrets = [username, password, ...searchParams.values(), ...parts].flatMap(spellings).filter(isTelling);
  return inTurn([(text) => text.replace(found, ADDRESS_MARK), ...[...new Set(secrets)].map((secret) => keyRemover(secret, ADDRESS_MARK))]);
}
