// The model lists that the last run got, kept in a file so that /model opens at once.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CustomProviders, Env, ModelInfo } from "@pure-agent/ai";

/** A model a picker can offer, with the provider that lists it. */
export type ModelEntry = ModelInfo & { provider: string };

/** Model lists by provider and endpoint (`cacheKey`), as the last run got them. */
type ModelCache = Record<string, ModelEntry[]>;

/** A provider's cache key: its name, and a hash of its base URL so a private host is never written down. */
export function cacheKey(name: string, env: Env, providers?: CustomProviders): string {
  const base = providers?.[name]?.baseURL ?? (name === "openai" || name === "openai-compatible" ? env.OPENAI_BASE_URL : env.ANTHROPIC_BASE_URL);
  return `${name}:${createHash("sha256")
    .update(base ?? "")
    .digest("hex")
    .slice(0, 12)}`;
}

/** The lists in `file`; none when it is missing or damaged. */
export function readModelCache(file: string | undefined): ModelCache {
  if (!file) return {};
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    return data && typeof data === "object" && !Array.isArray(data) ? (data as ModelCache) : {};
  } catch {
    return {};
  }
}

/** Keep the lists for the next run. Does not throw. */
export function writeModelCache(file: string | undefined, cache: ModelCache): void {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(cache));
  } catch {
    // A cache that can't be written only costs the next /model a wait.
  }
}
