// A small TOML subset: [tables], [[arrays of tables]], dotted headers, strings, numbers,
// booleans and single-line arrays. Enough for case.toml and Harbor's task.toml.
export type TomlValue = string | number | boolean | TomlValue[] | TomlTable;
export interface TomlTable {
  [key: string]: TomlValue;
}

function parseString(src: string, i: number): [string, number] {
  const quote = src[i];
  if (src.startsWith(quote.repeat(3), i)) {
    const end = src.indexOf(quote.repeat(3), i + 3);
    if (end < 0) throw new Error("unterminated multi-line string");
    let s = src.slice(i + 3, end);
    if (s.startsWith("\n")) s = s.slice(1);
    return [quote === '"' ? unescape(s) : s, end + 3];
  }
  let j = i + 1;
  let out = "";
  while (j < src.length && src[j] !== quote) {
    if (quote === '"' && src[j] === "\\") {
      out += src.slice(j, j + 2);
      j += 2;
    } else out += src[j++];
  }
  if (src[j] !== quote) throw new Error("unterminated string");
  return [quote === '"' ? unescape(out) : out, j + 1];
}

function unescape(s: string): string {
  return s.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, e: string) =>
    e[0] === "u" ? String.fromCharCode(parseInt(e.slice(1), 16)) : ({ n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\" } as Record<string, string>)[e] ?? e,
  );
}

function parseValue(src: string, i: number): [TomlValue, number] {
  const ch = src[i];
  if (ch === '"' || ch === "'") return parseString(src, i);
  if (ch === "[") {
    const arr: TomlValue[] = [];
    i++;
    for (;;) {
      // Skip separators and comments, which may follow any element of a multi-line array.
      while (i >= 0 && (/[\s,]/.test(src[i] ?? "") || src[i] === "#")) i = src[i] === "#" ? src.indexOf("\n", i) : i + 1;
      if (src[i] === "]") return [arr, i + 1];
      if (i >= src.length || i < 0) throw new Error("unterminated array");
      const [v, j] = parseValue(src, i);
      arr.push(v);
      i = j;
    }
  }
  if (ch === "{") {
    const end = src.indexOf("}", i);
    const inner = src.slice(i + 1, end).trim();
    return [inner ? parseToml(inner.split(",").join("\n")) : {}, end + 1];
  }
  const m = /^[^\s,\]#}]+/.exec(src.slice(i));
  if (!m) throw new Error(`bad value at ${i}`);
  const raw = m[0];
  const v = raw === "true" ? true : raw === "false" ? false : Number(raw.replace(/_/g, ""));
  if (typeof v === "number" && Number.isNaN(v)) throw new Error(`bad value: ${raw}`);
  return [v, i + raw.length];
}

const keyPath = (s: string) => s.split(".").map((k) => k.trim().replace(/^["']|["']$/g, ""));

export function parseToml(src: string): TomlTable {
  const root: TomlTable = {};
  let table = root;
  let i = 0;
  while (i < src.length) {
    const lineEnd = src.indexOf("\n", i) < 0 ? src.length : src.indexOf("\n", i);
    const line = src.slice(i, lineEnd).trim();
    if (!line || line.startsWith("#")) {
      i = lineEnd + 1;
      continue;
    }
    const header = /^\[(\[)?\s*([^\]]+?)\s*\]?\]\s*(#.*)?$/.exec(line);
    if (header) {
      const keys = keyPath(header[2]);
      let t = root;
      for (const [n, k] of keys.entries()) {
        const last = n === keys.length - 1;
        if (last && header[1]) {
          const arr = (t[k] ??= []) as TomlTable[];
          arr.push({});
          t = arr[arr.length - 1];
        } else {
          let next = t[k] ?? (t[k] = {});
          if (Array.isArray(next)) next = next[next.length - 1];
          t = next as TomlTable;
        }
      }
      table = t;
      i = lineEnd + 1;
      continue;
    }
    const eq = src.indexOf("=", i);
    if (eq < 0 || eq > lineEnd) throw new Error(`expected key = value: ${line}`);
    const keys = keyPath(src.slice(i, eq));
    let j = eq + 1;
    while (src[j] === " " || src[j] === "\t") j++;
    const [value, end] = parseValue(src, j);
    let t = table;
    for (const k of keys.slice(0, -1)) t = (t[k] ??= {}) as TomlTable;
    t[keys[keys.length - 1]] = value;
    const nl = src.indexOf("\n", end);
    i = nl < 0 ? src.length : nl + 1;
  }
  return root;
}
