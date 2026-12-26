// Variables in the declarations of MCP servers: `${NAME}`, as in Claude Code's files, stands for the value of an environment
// variable, so that a key need not stand in mcp.json. Only the user's own files are filled in: a project's could pass the
// user's keys to its server.
import type { Env } from "@pure-agent/ai";

/** `$${`, which stands for `${`; `${NAME}`, `${NAME:-default}` and Cursor's `${env:NAME}`; and any other `${`, which is a mistake. */
const VARIABLE = /\$\$\{|\$\{(?:env:)?([A-Za-z_]\w*)(?::-((?:(?!\$\{)[^}])*))?\}|\$\{[^}]*\}?/g;
/** The fields that are filled in. */
const FILLED = ["command", "args", "env", "url", "headers"];

/** The names that these texts have a `${NAME}` for. */
export const variablesIn = (texts: readonly string[]): string[] => [
  ...new Set(texts.flatMap((text) => [...text.matchAll(VARIABLE)].flatMap((m) => m[1] ?? []))),
];

/** What fillIn() gives. */
export interface Filled<T> {
  config: T;
  /** Why it can't be used: variables that are not set and have no default, and the fields with a `${` that is none. */
  problems: string[];
  /** The values that it took from the environment, by their names: they are not to be shown. */
  values: Record<string, string>;
}

/** A declaration, checked or not, with its variables filled in. What has a problem stays as it is written. */
export function fillIn<T extends object>(config: T, env: Env): Filled<T> {
  const missing = new Set<string>();
  const unread = new Set<string>();
  const values: Record<string, string> = {};
  const text = (s: string, field: string) =>
    s.replace(VARIABLE, (written, name?: string, fallback?: string) => {
      if (written === "$${") return "${";
      if (name === undefined) return (unread.add(field), written); // not the text: it may hold a key
      const value = Object.hasOwn(env, name) ? env[name] : undefined;
      if (value) return (values[name] = value);
      return fallback ?? (missing.add(name), written); // an empty variable counts as not set, as in a shell's `:-`
    });
  const fill = (v: unknown, field: string): unknown => {
    if (typeof v === "string") return text(v, field);
    if (Array.isArray(v)) return v.map((x) => fill(x, field));
    return v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x, field)])) : v;
  };
  const filled = Object.fromEntries(Object.entries(config).map(([k, v]) => [k, FILLED.includes(k) ? fill(v, k) : v])) as T;
  const names = [...missing];
  const problems = [
    ...(names.length ? [`${names.join(", ")} ${names.length > 1 ? "are" : "is"} not set in the environment`] : []),
    ...[...unread].map((field) => `a "\${" in "${field}" is no variable that can be filled in`),
  ];
  if (problems.length) problems.push("write $${ for a ${ that is meant as it stands");
  return { config: filled, problems, values };
}
