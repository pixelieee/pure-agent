import type { JSONSchema } from "./types.js";

/** The keywords validate() checks, and annotations it may ignore. Anything else is refused by checkSchema(). */
const KEYWORDS = new Set([
  "type",
  "properties",
  "required",
  "additionalProperties",
  "items",
  "minItems",
  "maxItems",
  "enum",
  "const",
  "anyOf",
  "minimum",
  "maximum",
  // Annotations.
  "title",
  "description",
  "format",
  "default",
  "examples",
  "$schema",
]);
const TYPES = new Set(["object", "string", "integer", "number", "boolean", "array", "null"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A schema validate() can enforce in full: only the keywords it knows (a schema it would check in part is refused,
 * not half-enforced). Returns an error message, or null.
 */
export function checkSchema(schema: unknown, at = "schema"): string | null {
  if (!isObject(schema)) return `${at} must be an object`;
  const s = schema;
  for (const key of Object.keys(s)) if (!KEYWORDS.has(key)) return `${at} uses "${key}", which is not supported`;
  if (s.type !== undefined && !TYPES.has(s.type as string)) return `${at}.type must be one of ${[...TYPES].join(", ")}`;
  if (s.properties !== undefined) {
    if (!isObject(s.properties)) return `${at}.properties must be an object`;
    for (const [k, v] of Object.entries(s.properties)) {
      const err = checkSchema(v, `${at}.properties.${k}`);
      if (err) return err;
    }
  }
  if (s.required !== undefined && !(Array.isArray(s.required) && s.required.every((k) => typeof k === "string")))
    return `${at}.required must be a list of names`;
  if (s.additionalProperties !== undefined && typeof s.additionalProperties !== "boolean") {
    const err = checkSchema(s.additionalProperties, `${at}.additionalProperties`);
    if (err) return err;
  }
  if (s.items !== undefined) {
    const err = checkSchema(s.items, `${at}.items`);
    if (err) return err;
  }
  if (s.anyOf !== undefined) {
    if (!Array.isArray(s.anyOf) || !s.anyOf.length) return `${at}.anyOf must be a non-empty list`;
    for (const [i, v] of s.anyOf.entries()) {
      const err = checkSchema(v, `${at}.anyOf[${i}]`);
      if (err) return err;
    }
  }
  if (s.enum !== undefined && !Array.isArray(s.enum)) return `${at}.enum must be a list`;
  for (const k of ["minItems", "maxItems"]) {
    const limit = s[k];
    if (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 0))
      return `${at}.${k} must be a non-negative integer`;
  }
  for (const k of ["minimum", "maximum"]) if (s[k] !== undefined && !Number.isFinite(s[k])) return `${at}.${k} must be a finite number`;
  return null;
}

function same(a: unknown, b: unknown): boolean {
  const stack: [unknown, unknown][] = [[a, b]];
  while (stack.length) {
    const [left, right] = stack.pop()!;
    if (left === right) continue;
    if (Array.isArray(left)) {
      if (!Array.isArray(right) || left.length !== right.length) return false;
      for (let i = 0; i < left.length; i++) stack.push([left[i], right[i]]);
      continue;
    }
    if (!isObject(left) || !isObject(right)) return false;
    const keys = Object.keys(left);
    if (keys.length !== Object.keys(right).length) return false;
    for (const key of keys) {
      if (!Object.hasOwn(right, key)) return false;
      stack.push([left[key], right[key]]);
    }
  }
  return true;
}

function describeExpected(value: unknown, fallback: string): string {
  try {
    return JSON.stringify(value);
  } catch (err) {
    // Node 22 can parse values too deeply nested for JSON.stringify.
    if (err instanceof RangeError) return fallback;
    throw err;
  }
}

/** Minimal JSON Schema check for tool inputs. Returns an error message, or null when valid. */
export function validate(schema: JSONSchema, value: unknown, at = "input"): string | null {
  switch (schema.type) {
    case "object":
      if (!isObject(value)) return `${at} must be an object`;
      break;
    case "array":
      if (!Array.isArray(value)) return `${at} must be an array`;
      break;
    case "string":
      if (typeof value !== "string") return `${at} must be a string`;
      break;
    case "integer":
      if (!Number.isInteger(value)) return `${at} must be an integer`;
      break;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return `${at} must be a number`;
      break;
    case "boolean":
      if (typeof value !== "boolean") return `${at} must be a boolean`;
      break;
    case "null":
      if (value !== null) return `${at} must be null`;
      break;
  }
  if (isObject(value)) {
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) return `${at}.${key} is required`;
    }
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      if (!Object.hasOwn(value, key) || value[key] === undefined) continue;
      const err = validate(sub, value[key], `${at}.${key}`);
      if (err) return err;
    }
    const extra = schema.additionalProperties;
    if (extra !== undefined && extra !== true) {
      for (const key of Object.keys(value)) {
        if (schema.properties && Object.hasOwn(schema.properties, key)) continue;
        if (extra === false) return `${at}.${key} is not allowed`;
        const err = validate(extra, value[key], `${at}.${key}`);
        if (err) return err;
      }
    }
  } else if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) return `${at} must have at least ${schema.minItems} items`;
    if (schema.maxItems !== undefined && value.length > schema.maxItems) return `${at} must have at most ${schema.maxItems} items`;
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        const err = validate(schema.items, value[i], `${at}[${i}]`);
        if (err) return err;
      }
    }
  }
  if (schema.enum && !schema.enum.some((e) => same(e, value))) return `${at} must be one of ${describeExpected(schema.enum, "the allowed values")}`;
  if (schema.const !== undefined && !same(schema.const, value)) return `${at} must be ${describeExpected(schema.const, "the specified constant")}`;
  if (schema.anyOf && !schema.anyOf.some((s) => validate(s, value, at) === null))
    return `${at} matches none of the allowed shapes (first: ${validate(schema.anyOf[0]!, value, at)})`;
  if (typeof value === "number") {
    if (schema.type === undefined && !Number.isFinite(value)) return `${at} must be a number`;
    if (schema.minimum !== undefined && value < schema.minimum) return `${at} must be >= ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${at} must be <= ${schema.maximum}`;
  }
  return null;
}
