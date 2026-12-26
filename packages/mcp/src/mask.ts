// The values of a declaration, taken out of a server's error texts: a server, or a program that can't start, may repeat them.
// A mark says where each one stands, so that the user can look it up: `<args[1]>`, `<headers.Authorization>`. It knows a value
// as it is written, and in the usual ways to write it otherwise; a server that changes it in another way is not caught.
import fs from "node:fs";
import path from "node:path";
import type { McpServerConfig } from "./config.js";
import { isSecretName } from "./env.js";

const LETTERS = /^[A-Za-z]+$/;
/** What stands before a value: `NAME=`, `X-Key: `, `/key:`. */
const SEPARATOR = /[=:]\s*/;
/** The word before a login, in a header; it is no key. */
const SCHEME = /^(?:basic|bearer|digest|negotiate|token|api-?key)[=:]?$/i;
const escaped = (s: string) => s.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&");
/** `change(s)`, or `s` as it is when that can't be done to it. */
const tried = (change: (s: string) => string, s: string) => {
  try {
    return change(s);
  } catch {
    return s;
  }
};

/** Something on this disk: a file or a directory is no key, and the user needs its name. Asks no other machine. */
function onDisk(value: string, cwd: string): boolean {
  const p = path.resolve(cwd, value);
  return !/^[\\/]{2}/.test(p) && fs.existsSync(p);
}

/** Each value and its mark. A shorter one than its limit says nothing, and would stand all over the text. */
function valuesOf(c: McpServerConfig, cwd: string, secrets: Record<string, string>): Map<string, string> {
  const out = new Map<string, string>();
  const add = (mark: string, value: string, least: number) => {
    // As it is, and as in a URL or in JSON.
    for (const v of [value, tried(decodeURIComponent, value), tried(encodeURIComponent, value), JSON.stringify(value).slice(1, -1)])
      if (v.length >= least && !out.has(v)) out.set(v, `<${mark}>`);
  };
  const addUrl = (mark: string, u: URL) => {
    const login = [u.username, u.password];
    for (const part of login) add(`${mark} login`, part, 4);
    if (u.password) add(`${mark} login`, Buffer.from(login.map((s) => tried(decodeURIComponent, s)).join(":")).toString("base64"), 4);
    const pairs = u.search.slice(1).split(/[&=]/);
    for (const part of [u.search.slice(1), ...u.searchParams.values(), ...pairs.filter((_, i) => i % 2)]) add(`${mark} query`, part, 4);
    // Some services put a key in the path.
    for (const part of u.pathname.split("/")) add(`${mark} path`, part, 16);
  };
  /** A value whole, its words, and what follows a name in them: `NAME=key`, `X-Key: key`, `Bearer key`, JSON. */
  const addText = (mark: string, text: string, least: number, secret: boolean) => {
    for (const word of new Set([text, ...text.split(/[\s"'`,;{}[\]()<>]+/)])) {
      if (word !== text && SCHEME.test(word)) continue;
      let rest = word;
      let named = secret;
      for (let depth = 0; depth < 4 && rest; depth++) {
        if (/^[a-z][a-z\d+.-]*:\/\//i.test(rest) && URL.canParse(rest)) addUrl(mark, new URL(rest));
        // A plain word, such as "serve" or "production", is a key only where a name says so.
        if (named || (!(LETTERS.test(rest) && rest.length < 16) && !onDisk(rest, cwd))) add(mark, rest, named ? 4 : rest === text ? least : 8);
        const at = SEPARATOR.exec(rest);
        if (!at || onDisk(rest, cwd)) break;
        named ||= isSecretName(rest.slice(0, at.index));
        rest = rest.slice(at.index + at[0].length);
        // `Authorization: Bearer key`
        if (named) for (const part of rest.split(/\s+/)) if (!SCHEME.test(part)) add(mark, part, 4);
      }
    }
  };
  for (const [name, v] of Object.entries(secrets)) if (!onDisk(v, cwd)) for (const as of [v, Buffer.from(v).toString("base64")]) add(name, as, 4);
  for (const [name, v] of Object.entries(c.headers ?? {})) addText(`headers.${name}`, v, 4, true);
  for (const [name, v] of Object.entries(c.env ?? {})) addText(`env.${name}`, v, isSecretName(name) ? 4 : 8, isSecretName(name));
  for (const [i, arg] of (c.args ?? []).entries()) {
    const before = c.args![i - 1] ?? "";
    addText(`args[${i}]`, arg, 4, /^-[^=]*$/.test(before) && isSecretName(before)); // --token, then the key
  }
  if (c.url && URL.canParse(c.url)) addUrl("url", new URL(c.url));
  return out;
}

/**
 * A function that puts marks in place of a declaration's own values: its arguments, environment and headers, and the
 * login, the query and any long part of the path in its URL. Plain words and paths on this disk stay. `cwd` is where the
 * server runs. `secrets` are further values, by their marks: each is taken out wherever it stands. `cut` says that the start of the text is missing, which may be in the middle of a value.
 */
export function maskOf(config: McpServerConfig, cwd = process.cwd(), secrets: Record<string, string> = {}): (text: string, cut?: boolean) => string {
  const values = valuesOf(config, cwd, secrets);
  if (!values.size) return (text) => text;
  const longest = [...values.keys()].sort((a, b) => b.length - a.length);
  // A plain word is no part of a longer one, nor a number: an argument "serve" stays out of "server", 3000 out of 30000.
  const pattern = (v: string) =>
    LETTERS.test(v) && v.length < 16 ? `(?<![A-Za-z])${v}(?![A-Za-z])` : /^\d+$/.test(v) ? `(?<!\\d)${v}(?!\\d)` : escaped(v);
  return (text, cut = false) => {
    let rest = text;
    let mark = "";
    if (cut)
      for (const v of longest) {
        let from = Math.max(1, v.length - text.length);
        while (from < v.length && !text.startsWith(v.slice(from))) from++;
        if (v.length - from > text.length - rest.length) [rest, mark] = [text.slice(v.length - from), values.get(v)!];
      }
    const found = longest.filter((v) => rest.includes(v));
    if (!found.length) return mark + rest;
    try {
      return mark + rest.replace(new RegExp(found.map(pattern).join("|"), "g"), (v) => values.get(v)!);
    } catch {
      return "(not shown: it repeats too much of the declaration to take the values out)"; // a pattern has a largest size
    }
  };
}
