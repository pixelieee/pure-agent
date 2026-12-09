import type { JSONSchema } from "./types.js";

/** Minimal JSON Schema check for tool inputs. Returns an error message, or null when valid. */
export function validate(schema: JSONSchema, value: unknown, at = "input"): string | null {
  switch (schema.type) {
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return `${at} must be an object`;
      const obj = value as Record<string, unknown>;
      for (const key of schema.required ?? []) if (obj[key] === undefined) return `${at}.${key} is required`;
      for (const [key, sub] of Object.entries(schema.properties ?? {})) {
        if (obj[key] === undefined) continue;
        const err = validate(sub, obj[key], `${at}.${key}`);
        if (err) return err;
      }
      break;
    }
    case "array":
      if (!Array.isArray(value)) return `${at} must be an array`;
      if (schema.items) {
        for (let i = 0; i < value.length; i++) {
          const err = validate(schema.items, value[i], `${at}[${i}]`);
          if (err) return err;
        }
      }
      break;
    case "string":
      if (typeof value !== "string") return `${at} must be a string`;
      break;
    case "integer":
      if (!Number.isInteger(value)) return `${at} must be an integer`;
      break;
    case "number":
      if (typeof value !== "number" || Number.isNaN(value)) return `${at} must be a number`;
      break;
    case "boolean":
      if (typeof value !== "boolean") return `${at} must be a boolean`;
      break;
  }
  if (schema.enum && !schema.enum.includes(value)) return `${at} must be one of ${JSON.stringify(schema.enum)}`;
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) return `${at} must be >= ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${at} must be <= ${schema.maximum}`;
  }
  return null;
}
