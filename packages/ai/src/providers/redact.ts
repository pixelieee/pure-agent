// Keeps the API key out of the errors that quote it. An endpoint may put the key it was sent in its error text, whole
// or shortened, and pure shows that text and saves it in the session log. Every provider's errors go through here.

/** What stands in place of a key. */
const KEY_MARK = "[API key]";

/** The key for an endpoint that needs none, where the client insists on one. Not a secret. */
export const NO_KEY = "none";

/** A run of this many characters of the key is taken for a piece of it. Shorter ones may be ordinary words. */
const PIECE = 12;
/** A key shorter than this is replaced only where it stands alone, or an ordinary word would lose letters. */
const SHORT = 8;

/** What endpoints put for the characters they leave out: `sk-abc***wxyz`, `sk-abc...wxyz`. */
const MASK = /[*•●·…]+|\.{3,}|[xX]{4,}/g;

const wordChar = (c: string | undefined): boolean => c !== undefined && /[\p{L}\p{N}_]/u.test(c);

/** The shortened forms: the key's first characters, a mask, its last ones; at least three of the key's in all. */
function withoutMasked(text: string, key: string): string {
  let out = "";
  let from = 0;
  for (const m of text.matchAll(MASK)) {
    const end = m.index + m[0].length;
    let first = Math.min(key.length, m.index - from);
    while (first > 0 && !(text.startsWith(key.slice(0, first), m.index - first) && !wordChar(text[m.index - first - 1]))) first--;
    let last = Math.min(key.length, text.length - end);
    while (last > 0 && !(text.startsWith(key.slice(-last), end) && !wordChar(text[end + last]))) last--;
    if (first + last < 3) continue;
    out += text.slice(from, m.index - first) + KEY_MARK;
    from = end + last;
  }
  return out + text.slice(from);
}

/** Every run of PIECE or more characters that the key has too: a key that was cut off, or stands inside a longer word. */
function withoutPieces(text: string, key: string): string {
  let out = "";
  let from = 0;
  for (let i = 0; i + PIECE <= text.length; i++) {
    if (!key.includes(text.slice(i, i + PIECE))) continue;
    let end = i + PIECE;
    while (end < text.length && key.includes(text.slice(i, end + 1))) end++;
    out += text.slice(from, i) + KEY_MARK;
    from = end;
    i = end - 1;
  }
  return out + text.slice(from);
}

/** `text` with KEY_MARK for each occurrence of `key`: whole, shortened with a mask, or a long piece of it. */
export function redactKey(text: string, key: string | null | undefined): string {
  if (!key || key === NO_KEY) return text;
  const whole =
    key.length >= SHORT
      ? text.replaceAll(key, KEY_MARK)
      : text.split(key).reduce((before, after) => before + (wordChar(before.at(-1)) || wordChar(after[0]) ? key : KEY_MARK) + after);
  return withoutPieces(withoutMasked(whole, key), key);
}

/**
 * Redact an error that another library made from an endpoint's answer, in place, so that its class stays: its strings,
 * the parsed body it carries, and its causes. Anything else thrown is left as it is.
 */
export function redactError(err: unknown, keys: (string | null | undefined)[]): void {
  const clean = (text: string) => keys.reduce<string>(redactKey, text);
  const seen = new Set<unknown>();
  for (let e = err; e instanceof Error && !seen.has(e); e = e.cause) {
    seen.add(e);
    for (const name of Object.getOwnPropertyNames(e)) {
      const value = (e as unknown as Record<string, unknown>)[name];
      const plain = Array.isArray(value) || (typeof value === "object" && value !== null && Object.getPrototypeOf(value) === Object.prototype);
      if (typeof value !== "string" && !plain) continue;
      try {
        const text = typeof value === "string" ? value : JSON.stringify(value);
        const redacted = clean(text);
        if (redacted !== text) Object.defineProperty(e, name, { value: typeof value === "string" ? redacted : JSON.parse(redacted) });
      } catch {
        // A frozen error, or a body that is no JSON: not made by the SDK.
      }
    }
  }
}
