// Where a text stops being JSON. The parser's own message may quote the text, and a settings file can hold keys.
const SPACE = /[ \t\r\n]*/y;
const TOKEN =
  /[{}[\],:]|"[^"\\\x00-\x1f]*(?:\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4})[^"\\\x00-\x1f]*)*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y;

/** What may come next: a value, a key, a colon, or a comma or the end; `…OrEnd` right after an opening bracket. */
type Next = "value" | "valueOrEnd" | "key" | "keyOrEnd" | "colon" | "comma";

/** The offset of the first thing that does not belong there, or of the end when the text is cut short. */
function problemAt(text: string): number {
  const open: ("}" | "]")[] = [];
  let next: Next = "value";
  for (let at = 0; ; ) {
    SPACE.lastIndex = at;
    at += SPACE.exec(text)![0].length;
    TOKEN.lastIndex = at;
    const token = TOKEN.exec(text)?.[0];
    if (token === undefined) return at;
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
      if (token[0] !== '"') return at;
      next = "colon";
    } else if (token === "{" || token === "[") {
      open.push(token === "{" ? "}" : "]");
      next = token === "{" ? "keyOrEnd" : "valueOrEnd";
    } else if (/^[}\],:]/.test(token)) return at;
    else next = "comma";
    at += token.length;
  }
}

/** For a text that JSON.parse refused: that it is not valid JSON and where, in words that quote none of it. */
export function jsonProblem(text: string): string {
  const before = text.slice(0, problemAt(text)).split("\n");
  return `not valid JSON (line ${before.length}, column ${before.at(-1)!.length + 1})`;
}
