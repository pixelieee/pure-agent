// The values of a declaration, taken out of a server's error texts: a server, or a program that can't start, may repeat them.
// A mark says where each one stands, so that the user can look it up: `<args[1]>`, `<headers.Authorization>`.
import type { McpServerConfig } from "./config.js";
import { isSecretName } from "./env.js";

const LETTERS = /^[A-Za-z]+$/;
const escaped = (s: string) => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
const decoded = (s: string) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** Each value and its mark. A shorter one than its limit says nothing, and would stand all over the text. */
function valuesOf(c: McpServerConfig): Map<string, string> {
  const out = new Map<string, string>();
  const add = (mark: string, value: string, least = 4) => {
    // As it is, and as in a URL or in JSON.
    for (const v of [value, decoded(value), JSON.stringify(value).slice(1, -1)]) if (v.length >= least && !out.has(v)) out.set(v, `<${mark}>`);
  };
  const addUrl = (mark: string, text: string) => {
    if (!URL.canParse(text)) return;
    const u = new URL(text);
    for (const part of [u.username, u.password]) add(`${mark} login`, part);
    for (const part of [
      u.search.slice(1),
      ...u.searchParams.values(),
      ...u.search
        .slice(1)
        .split(/[&=]/)
        .filter((_, i) => i % 2),
    ])
      add(`${mark} query`, part);
    // Some services put a key in the path.
    for (const part of u.pathname.split("/")) add(`${mark} path`, part, 16);
  };
  for (const [name, v] of Object.entries(c.headers ?? {})) {
    add(`headers.${name}`, v);
    for (const word of v.split(/\s+/)) add(`headers.${name}`, word, 8); // "Bearer …"
  }
  for (const [name, v] of Object.entries(c.env ?? {})) {
    add(`env.${name}`, v, isSecretName(name) ? 4 : 8);
    addUrl(`env.${name}`, v);
  }
  for (const [i, arg] of (c.args ?? []).entries()) {
    add(`args[${i}]`, arg);
    const value = arg.replace(/^-[^=]*=/, ""); // --key=…
    add(`args[${i}]`, value);
    addUrl(`args[${i}]`, value);
  }
  if (c.url) addUrl("url", c.url);
  return out;
}

/**
 * A function that puts marks in place of a declaration's own values: its arguments, environment and headers, and the
 * login, the query and any long part of the path in its URL. `cut` says that the start of the text is missing, which may
 * be in the middle of a value.
 */
export function maskOf(config: McpServerConfig): (text: string, cut?: boolean) => string {
  const values = valuesOf(config);
  if (!values.size) return (text) => text;
  const longest = [...values.keys()].sort((a, b) => b.length - a.length);
  // A plain word is no part of a longer one: an argument "serve" stays out of "server".
  const any = new RegExp(longest.map((v) => (LETTERS.test(v) ? `(?<![A-Za-z])${v}(?![A-Za-z])` : escaped(v))).join("|"), "g");
  return (text, cut = false) => {
    let rest = text;
    let mark = "";
    if (cut)
      for (const v of longest) {
        let from = Math.max(1, v.length - text.length);
        while (from < v.length && !text.startsWith(v.slice(from))) from++;
        if (v.length - from > text.length - rest.length) [rest, mark] = [text.slice(v.length - from), values.get(v)!];
      }
    return mark + rest.replace(any, (v) => values.get(v)!);
  };
}
