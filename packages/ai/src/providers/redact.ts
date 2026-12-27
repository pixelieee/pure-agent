// Keeps the API key out of the errors that quote it. An endpoint may put the key it was sent in its error text, whole
// or shortened, and pure shows that text and saves it in the session log. Every provider's errors go through here.

/** What stands in place of a key. */
const KEY_MARK = "[API key]";
/** What stands in place of a header's value, which may be no secret. */
export const HEADER_MARK = "[header value]";
/** Marks that are there already: those stay as they are. */
const MARKS = /(\[API key\]|\[header value\]|\[address\])/;

/** Takes something out of a text. */
export type Clean = (text: string) => string;

/** The key for an endpoint that needs none, where the client insists on one. Not a secret. */
export const NO_KEY = "none";

/** A run of this many characters of the key is taken for a piece of it. Shorter ones may be ordinary words. */
const PIECE = 12;
/** A key shorter than this is replaced only where it stands alone, or an ordinary word would lose letters. */
const SHORT = 8;
/** An error text is cut here first: a body has no size limit, and the search takes time. */
const MAX_TEXT = 64 * 1024;

/** What endpoints put for the characters they leave out: `sk-abc***wxyz`, `sk-abc...wxyz`. */
const MASK = /[*•●·…]+|\.{3,}|[xX]{4,}/g;

/**
 * What may be a part of the same name as the character beside it, as the inside of a class of a regular expression. Other
 * alphabets are not: Chinese, for one, has no space between a name and the sentence around it.
 */
export const NAME_CHARS = String.raw`\p{Script=Latin}0-9`;
/** An escape whose last letter is no part of the name after it: of JSON (`\n`), of an address (`%2F`), or a colour. */
export const ESCAPE = String.raw`(?:\\[bfnrt]|\\u[0-9a-f]{4}|%[0-9a-f]{2}|(?:\x1b|\\u001b)\[[\d;]*m)`;

const WORD_CHAR = new RegExp(`[${NAME_CHARS}_]`, "u");
const ENDS_IN_ESCAPE = new RegExp(`${ESCAPE}$`, "i");
const wordChar = (c: string | undefined): boolean => c !== undefined && WORD_CHAR.test(c);
/** Whether a word may start at `i`. */
const opens = (text: string, i: number): boolean => !wordChar(text[i - 1]) || ENDS_IN_ESCAPE.test(text.slice(Math.max(0, i - 24), i));

/** The shortened forms: the key's first characters, a mask, its last ones; at least three of the key's in all. */
function withoutMasked(text: string, key: string, mark: string): string {
  let out = "";
  let from = 0;
  for (const m of text.matchAll(MASK)) {
    const end = m.index + m[0].length;
    let first = Math.min(key.length, m.index - from);
    while (first > 0 && !(text.startsWith(key.slice(0, first), m.index - first) && opens(text, m.index - first))) first--;
    let last = Math.min(key.length, text.length - end);
    while (last > 0 && !(text.startsWith(key.slice(-last), end) && !wordChar(text[end + last]))) last--;
    if (first + last < 3) continue;
    out += text.slice(from, m.index - first) + mark;
    from = end + last;
  }
  return out + text.slice(from);
}

/**
 * Every run of PIECE or more characters that the key has too: a key that was cut off, or stands inside a longer word.
 * `read`: the text as it is compared, character for character.
 */
function withoutPieces(text: string, key: string, mark: string, read = text): string {
  let out = "";
  let from = 0;
  for (let i = 0; i + PIECE <= text.length; i++) {
    if (!key.includes(read.slice(i, i + PIECE))) continue;
    let end = i + PIECE;
    while (end < text.length && key.includes(read.slice(i, end + 1))) end++;
    out += text.slice(from, i) + mark;
    from = end;
    i = end - 1;
  }
  return out + text.slice(from);
}

/** Base64 in the letters for URLs, whichever it had. */
const urlLetters = (text: string) => text.replaceAll("+", "-").replaceAll("/", "_");

/** Shorter values of a header, such as `true`, are no secrets, and common words. */
const MIN_HEADER = 8;

/** The values in ANTHROPIC_CUSTOM_HEADERS ("Name: value" on each line) that may be secret, without `Bearer` or `Basic`. */
export const headerSecrets = (headers = ""): string[] =>
  headers
    .split("\n")
    .map((line) =>
      line
        .replace(/^[^:]*:/, "")
        .trim()
        .replace(/^(?:bearer|basic)\s+/i, ""),
    )
    .filter((value) => value.length >= MIN_HEADER);

/** What base64, in the letters for URLs, makes of the key wherever it stands in a longer text, such as `user:<key>` in Basic authentication. */
function base64Forms(key: string): string[] {
  return [0, 1, 2].map((before) => {
    const bits = 8 * before;
    const encoded = Buffer.concat([Buffer.alloc(before), Buffer.from(key)]);
    // Without the characters at both ends that also depend on what stands beside the key.
    return encoded.toString("base64url").slice(Math.ceil(bits / 6), Math.floor((8 * encoded.length) / 6));
  });
}

/** `text` without `key`, which is as the text has it. */
function without(text: string, key: string, mark: string): string {
  const whole = text.replaceAll(key, (found, at: number) =>
    key.length >= SHORT || (opens(text, at) && !wordChar(text[at + key.length])) ? mark : found,
  );
  return withoutPieces(withoutMasked(whole, key, mark), key, mark);
}

/**
 * Puts `mark` for each occurrence of `key`: whole, shortened with a mask, or a long piece of it, also in base64.
 * A mark that is there already stays as it is. Text over MAX_TEXT is cut.
 */
export function keyRemover(key: string | null | undefined, mark = KEY_MARK): Clean {
  const bare = key?.trim();
  if (!bare || bare === NO_KEY) return (text) => text;
  const base64 = Buffer.from(bare).toString("base64");
  // As it is, inside JSON text, and by itself in base64, with and without the padding: that may be too short for a piece.
  const forms = [...new Set([bare, JSON.stringify(bare).slice(1, -1), base64, base64.replace(/=+$/, ""), Buffer.from(bare).toString("base64url")])];
  const encoded = base64Forms(bare);
  // Every second part is a mark.
  const unmarked = (text: string, clean: Clean) =>
    text
      .split(MARKS)
      .map((part, i) => (i % 2 ? part : clean(part)))
      .join("");
  return cutFirst(bare.length, (text) => {
    let out = text;
    for (const form of forms) out = unmarked(out, (part) => without(part, form, mark));
    for (const form of encoded) out = unmarked(out, (part) => withoutPieces(part, form, mark, urlLetters(part)));
    return out;
  });
}

/**
 * Cleans no more than the first MAX_TEXT characters, and drops the rest. The cut may have left a piece at the end of what
 * `clean` takes out, which has up to `length` characters: that goes too, also in base64.
 */
export function cutFirst(length: number, clean: Clean): Clean {
  return (text) => {
    if (text.length <= MAX_TEXT) return clean(text);
    const out = clean(text.slice(0, MAX_TEXT));
    return cutTo(out, Math.max(0, out.length - 2 * length));
  };
}

/** The first `max` characters of a cleaned text, and the rest of a mark that would be cut in two. */
export function cutTo(text: string, max = text.length): string {
  let end = max;
  for (const m of text.matchAll(new RegExp(MARKS, "g"))) if (m.index < max && m.index + m[0].length > max) end = m.index + m[0].length;
  return text.slice(0, end);
}

/** All of them, one after the other. */
export const inTurn =
  (cleans: readonly Clean[]): Clean =>
  (text) =>
    cleans.reduce((t, clean) => clean(t), text);

/**
 * A value with its texts cleaned, for what another library made from an endpoint's answer: strings, the lists and plain
 * objects that hold them, headers, and errors. An error is changed in place, with its causes, so that its class stays.
 */
export function redactValue(value: unknown, clean: Clean, seen = new Set<unknown>()): unknown {
  if (typeof value === "string") return clean(value);
  if (typeof value === "number") {
    const text = clean(String(value));
    return text === String(value) ? value : text;
  }
  if (typeof value !== "object" || value === null || seen.has(value)) return value;
  seen.add(value);
  if (value instanceof Error) {
    for (const name of Object.getOwnPropertyNames(value)) {
      const own = value as unknown as Record<string, unknown>;
      try {
        const cleaned = redactValue(own[name], clean, seen);
        if (cleaned !== own[name]) own[name] = cleaned;
      } catch {
        // A frozen error: not made by the SDK.
      }
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((v) => redactValue(v, clean, seen));
  if (value instanceof Headers) return new Headers([...value].map(([k, v]): [string, string] => [k, clean(v)]));
  if (Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [clean(k), redactValue(v, clean, seen)]));
}
