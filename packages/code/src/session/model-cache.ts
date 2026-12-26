// The model lists that the last run got, kept in a file so that /model opens at once.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { CustomProviders, Env, ModelInfo } from "@pure-agent/ai";
import { replaceFile, sweepTemporary } from "../common/replace-file.js";
import { isObject } from "../config/settings.js";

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

/** A row of the file as a model; undefined when it is none. A name, a window or levels that can't be such are left out. */
function entryOf(row: unknown): ModelEntry | undefined {
  if (!isObject(row) || typeof row.id !== "string" || typeof row.provider !== "string") return undefined;
  const { name, contextWindow, efforts, ...rest } = row;
  return {
    ...(rest as unknown as ModelEntry),
    ...(typeof name === "string" ? { name } : {}),
    ...(typeof contextWindow === "number" && contextWindow > 0 ? { contextWindow } : {}),
    ...(Array.isArray(efforts) ? { efforts: efforts.filter((e) => typeof e === "string") } : {}),
  };
}

/** The lists in `file`, as far as they are lists of models; none when it is missing or damaged. */
export function readModelCache(file: string | undefined): ModelCache {
  if (!file) return {};
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8")) as unknown;
    if (!isObject(data)) return {};
    return Object.fromEntries(Object.entries(data).map(([key, rows]) => [key, Array.isArray(rows) ? rows.flatMap((row) => entryOf(row) ?? []) : []]));
  } catch {
    return {};
  }
}

/** Keep the lists for the next run. Does not throw. */
export function writeModelCache(file: string | undefined, cache: ModelCache): void {
  if (!file) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    sweepTemporary(path.dirname(file), path.basename(file));
    // Not in place when that fails: another pure could read half a list.
    replaceFile(file, Buffer.from(JSON.stringify(cache), "utf8"));
  } catch {
    // A cache that can't be written only costs the next /model a wait.
  }
}
