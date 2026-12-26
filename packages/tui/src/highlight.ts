// Syntax highlighting for code blocks and diffs: one small tokenizer configured per language, line
// by line, carrying open block comments and multi-line strings to the next line. Input must already
// be safe (no control characters); output only adds colour, so its width is the input's width.
import type { Theme, Token } from "./theme.js";

interface Lang {
  keywords: Set<string>;
  /** Built-in type names; `caps` also counts Capitalized identifiers as types. */
  types?: Set<string>;
  caps?: boolean;
  line?: string[];
  block?: [string, string];
  /** String delimiters; those in `multi` may span lines. */
  strings: string[];
  multi?: string[];
  /** `$name` and `${...}` variables (shells). */
  vars?: boolean;
  /** Keywords match in any case (PowerShell). */
  nocase?: boolean;
}

const words = (s: string) => new Set(s.split(" "));
const C_KEYWORDS =
  "if else for while do switch case default break continue return goto sizeof typedef struct union enum const static extern " +
  "inline volatile class public private protected virtual override new delete this throw try catch finally namespace using " +
  "template typename import package extends implements interface abstract final void null true false nullptr var val fun let " +
  "func self super is as in out ref readonly async await yield where when object operator internal sealed";
const TS_KEYWORDS =
  "const let var function return if else for while do switch case default break continue new delete typeof instanceof in of " +
  "class extends super this import export from as async await yield try catch finally throw interface type enum implements " +
  "public private protected readonly static abstract declare namespace keyof satisfies get set null undefined true false void";

const LANGS: Record<string, Lang> = {
  ts: {
    keywords: words(TS_KEYWORDS),
    types: words("string number boolean any unknown never object bigint symbol"),
    caps: true,
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "'", "`"],
    multi: ["`"],
  },
  json: { keywords: words("true false null"), strings: ['"'] },
  py: {
    keywords: words(
      "def class return if elif else for while in not and or is import from as with try except finally raise pass break continue " +
        "lambda yield global nonlocal assert del async await match case None True False self",
    ),
    types: words("int str float bool list dict set tuple bytes object"),
    caps: true,
    line: ["#"],
    strings: ['"""', "'''", '"', "'"],
    multi: ['"""', "'''"],
  },
  rs: {
    keywords: words(
      "fn let mut const static if else match for while loop in return break continue struct enum impl trait type pub use mod crate " +
        "self Self super where as ref move async await dyn unsafe extern true false",
    ),
    types: words("i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str String"),
    caps: true,
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"'],
  },
  go: {
    keywords: words(
      "func package import var const type struct interface map chan go defer select if else for range switch case default " +
        "break continue return fallthrough goto nil true false iota",
    ),
    types: words("int int8 int16 int32 int64 uint uint8 uint16 uint32 uint64 float32 float64 string bool byte rune error any"),
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "`", "'"],
    multi: ["`"],
  },
  sh: {
    keywords: words("if then else elif fi for while until do done case esac in function return export local readonly set unset source"),
    line: ["#"],
    strings: ['"', "'"],
    vars: true,
  },
  ps1: {
    keywords: words("if elseif else foreach for while do until switch function param return try catch finally throw begin process end in"),
    line: ["#"],
    block: ["<#", "#>"],
    strings: ['"', "'"],
    vars: true,
    nocase: true,
  },
  yaml: { keywords: words("true false null yes no on off"), line: ["#"], strings: ['"', "'"] },
  c: {
    keywords: words(C_KEYWORDS),
    types: words("int char float double long short unsigned signed bool string auto size_t"),
    caps: true,
    line: ["//"],
    block: ["/*", "*/"],
    strings: ['"', "'"],
  },
};

const ALIASES: Record<string, string> = {
  js: "ts",
  javascript: "ts",
  typescript: "ts",
  tsx: "ts",
  jsx: "ts",
  mjs: "ts",
  cjs: "ts",
  mts: "ts",
  cts: "ts",
  jsonc: "json",
  json5: "json",
  python: "py",
  py3: "py",
  rust: "rs",
  golang: "go",
  bash: "sh",
  zsh: "sh",
  shell: "sh",
  console: "sh",
  shellsession: "sh",
  powershell: "ps1",
  pwsh: "ps1",
  ps: "ps1",
  yml: "yaml",
  h: "c",
  cpp: "c",
  "c++": "c",
  cc: "c",
  hpp: "c",
  java: "c",
  cs: "c",
  csharp: "c",
  kotlin: "c",
  kt: "c",
  swift: "c",
  markdown: "md",
  patch: "diff",
};

/** The highlighter's name for a fence tag or file extension (`TypeScript`, `tsx`, `.py`), if it has one. */
export function languageOf(tag: string): string | undefined {
  const t = tag.trim().toLowerCase().replace(/^\./, "");
  const id = ALIASES[t] ?? t;
  return id in LANGS || id === "md" || id === "diff" ? id : undefined;
}

const NUMBER = /^(?:0[xob][\da-f_]+|\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?)(?:[a-z_]\w*)?/i;
const IDENT = /^[A-Za-z_][\w-]*/;
/** Marks that belong to the character before them: a colour that ends between the two would split it on the screen. */
const MARKS = /^\p{M}+/u;
const startsAt = (s: string, i: number, list: string[] = []) => list.find((d) => s.startsWith(d, i));

export interface HighlightOptions {
  /** Comments look like the code around them: for text in which code that runs must not pass for one. */
  plainComments?: boolean;
}

/** Colours code one line at a time, remembering an open block comment or string between lines. */
export class Highlighter {
  /** The delimiter that closes the comment or string the previous line left open. */
  private open: { end: string; token: Token | null } | null = null;
  private readonly lang?: Lang;
  private readonly comment: Token | null;

  constructor(
    private readonly id: string | undefined,
    private readonly theme: Theme,
    opts: HighlightOptions = {},
  ) {
    this.comment = opts.plainComments ? null : "synComment";
    this.lang = id ? LANGS[id] : undefined;
  }

  line(s: string): string {
    const t = this.theme;
    if (this.id === "diff")
      return /^(\+\+\+|---|diff |index )/.test(s)
        ? t.bold(s)
        : s[0] === "+"
          ? t.fg("diffAdd", s)
          : s[0] === "-"
            ? t.fg("diffDel", s)
            : s.startsWith("@@")
              ? t.fg("accent", s)
              : s;
    if (this.id === "md") return /^#{1,6} /.test(s) ? t.bold(s) : s;
    const L = this.lang;
    if (!L) return s;
    let out = "";
    let i = 0;
    /** Add the next part, up to `end`, with the marks that follow it. */
    const paint = (token: Token | null, end: number) => {
      const stop = end + (MARKS.exec(s.slice(end))?.[0].length ?? 0);
      out += token ? t.fg(token, s.slice(i, stop)) : s.slice(i, stop);
      i = stop;
    };
    // Finish what the previous line left open.
    const close = (end: string, token: Token | null, from: number) => {
      const at = s.indexOf(end, from);
      const stop = at < 0 ? s.length : at + end.length;
      this.open = at < 0 ? { end, token } : null;
      paint(token, stop);
    };
    if (this.open) close(this.open.end, this.open.token, 0);
    while (i < s.length) {
      const c = s[i];
      const rest = s.slice(i);
      let m: RegExpExecArray | null;
      if (startsAt(s, i, L.line) && !(L.vars && /[$\w]/.test(s[i - 1] ?? ""))) paint(this.comment, s.length);
      else if (this.id === "py" && c === "@" && (m = /^@[\w.]+/.exec(rest))) paint("synFunction", i + m[0].length);
      else if (L.block && s.startsWith(L.block[0], i)) close(L.block[1], this.comment, i + L.block[0].length);
      else if (startsAt(s, i, L.strings)) {
        const d = startsAt(s, i, L.strings)!;
        if (L.multi?.includes(d)) close(d, "synString", i + d.length);
        else {
          let j = i + d.length;
          while (j < s.length && s[j] !== d) j += s[j] === "\\" ? 2 : 1;
          paint(this.id === "json" && /^\s*:/.test(s.slice(j + 1)) ? "synType" : "synString", Math.min(s.length, j + 1));
        }
      } else if (L.vars && c === "$" && (m = /^\$(?:\{[^}]*\}|[\w:]+|[?#@*!$0-9])/.exec(rest))) paint("synType", i + m[0].length);
      else if (/[\d]/.test(c) && !/[\w$]/.test(s[i - 1] ?? "") && (m = NUMBER.exec(rest))) paint("synNumber", i + m[0].length);
      else if ((m = IDENT.exec(rest)) && !/[\w$]/.test(s[i - 1] ?? "")) {
        // Hyphens belong to names only in PowerShell cmdlets and YAML keys.
        const word = this.id === "ps1" || this.id === "yaml" ? m[0] : m[0].replace(/-.*/, "");
        const key = L.nocase ? word.toLowerCase() : word;
        const after = s.slice(i + word.length);
        const token: Token | null = L.keywords.has(key)
          ? "synKeyword"
          : this.id === "yaml" && /^\s*:(\s|$)/.test(after) && /^\s*(?:-\s+)?$/.test(s.slice(0, i))
            ? "synType"
            : L.types?.has(word) || (L.caps && /^[A-Z][a-z]/.test(word))
              ? "synType"
              : /^!?\s*\(/.test(after) || (this.id === "ps1" && /^\w+-\w+$/.test(word))
                ? "synFunction"
                : null;
        paint(token, i + word.length);
      } else paint(null, i + 1);
    }
    return out;
  }
}

/** Highlighting stops paying for itself on very large blocks. */
export const HIGHLIGHT_MAX_LINES = 2000;
export const HIGHLIGHT_MAX_BYTES = 500_000;

/** Highlight a block of code; unknown languages and oversized blocks come back unchanged. */
export function highlight(lines: string[], lang: string | undefined, theme: Theme, opts?: HighlightOptions): string[] {
  const id = lang ? languageOf(lang) : undefined;
  if (!id || lines.length > HIGHLIGHT_MAX_LINES || lines.reduce((n, l) => n + l.length, 0) > HIGHLIGHT_MAX_BYTES) return lines;
  const h = new Highlighter(id, theme, opts);
  return lines.map((l) => h.line(l));
}
