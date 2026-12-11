// case.toml and Harbor's task.toml, read with smol-toml (full TOML 1.0, zero dependencies).
// Its tables have a null prototype, so a key such as __proto__ is plain data and can't reach
// Object.prototype. Malformed input (trailing text, unbalanced headers, ...) is an error.
import { parse, TomlError } from "smol-toml";

export type TomlValue = string | number | boolean | Date | TomlValue[] | TomlTable;
export interface TomlTable {
  [key: string]: TomlValue;
}

/** Parse TOML; errors say "line N, column M: what". */
export function parseToml(src: string): TomlTable {
  try {
    return parse(src) as TomlTable;
  } catch (err) {
    if (err instanceof TomlError)
      throw new Error(`line ${err.line}, column ${err.column}: ${err.message.split("\n")[0].replace(/^Invalid TOML document: /, "")}`);
    throw err;
  }
}
