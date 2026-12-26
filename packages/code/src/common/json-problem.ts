// Where a text stops being JSON. The parser's own message may quote the text, and a settings file can hold keys.
const SPACE = /[ \t\r\n]*/y;
const STRING = /"[^"\\\x00-\x1f]*/y;
/** An escape and the plain text after it: one at a time, as an expression for a whole string gives up on a very long one. */
const ESCAPE = /\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})[^"\\\x00-\x1f]*/y;
const TOKEN = /[{}[\],:]|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;

/** The end of the token at `at`; undefined when there is none that JSON has. */
function tokenEnd(text: string, at: number): number | undefined {
  const match = (re: RegExp, from: number): number | undefined => {
    re.lastIndex = from;
    return re.test(text) ? re.lastIndex : undefined;
  };
  if (text[at] !== '"') return match(TOKEN, at);
  let end = match(STRING, at)!;
  for (let next = match(ESCAPE, end); next !== undefined; next = match(ESCAPE, end)) end = next;
  return text[end] === '"' ? end + 1 : undefined;
}

/** What may come next: a value, a key, a colon, or a comma or the end; `…OrEnd` right after an opening bracket. */
type Next = "value" | "valueOrEnd" | "key" | "keyOrEnd" | "colon" | "comma";

/** The offset of the first thing that does not belong there, or of the end when the text is cut short. */
function problemAt(text: string): number {
  const open: ("}" | "]")[] = [];
  let next: Next = "value";
  for (let at = 0; ; ) {
    SPACE.lastIndex = at;
    at += SPACE.exec(text)![0].length;
    const end = tokenEnd(text, at);
    if (end === undefined) return at;
    const token = text[at] === '"' ? '"' : text.slice(at, end);
    const closes = token === open.at(-1);
    if (closes && (next === "comma" || next.endsWith("OrEnd"))) {
      open.pop();
      next = "comma";
    } else if (next === "comma") {
      if (token !== "," || !open.length) return at;
      next = open.at(-1) === "}" ? "key" : "value";
    } else if (next === "colon") {
      if (token !== ":") return at;
      next = "value";
    } else if (next === "key" || next === "keyOrEnd") {
      if (token !== '"') return at;
      next = "colon";
    } else if (token === "{" || token === "[") {
      open.push(token === "{" ? "}" : "]");
      next = token === "{" ? "keyOrEnd" : "valueOrEnd";
    } else if (/^[}\],:]/.test(token)) return at;
    else next = "comma";
    at = end;
  }
}

/** For a text that JSON.parse refused: that it is not valid JSON and where, in words that quote none of it. */
export function jsonProblem(text: string): string {
  const before = text.slice(0, problemAt(text)).split("\n");
  return `not valid JSON (line ${before.length}, column ${before.at(-1)!.length + 1})`;
}
