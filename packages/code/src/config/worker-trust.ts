// What a swarm's workers run of the project's without a saved approval. A worker reads the project's files for itself, maybe
// after a change, so it is not told to trust them: it gets the hashes that the lead goes by now.
import { isObject } from "./settings.js";

/** The variable that takes it to a worker. */
export const WORKER_TRUST = "PURE_WORKER_TRUST";

/** The hashes that a trust flag stands for (see McpSet.trusted). */
export interface WorkerTrust {
  mcp: string[];
}

const hashes = (v: unknown): string[] => (Array.isArray(v) ? v.filter((h) => typeof h === "string") : []);

/** The value of WORKER_TRUST. Anything else than what a lead writes there trusts nothing. */
export function parseWorkerTrust(text: string | undefined): WorkerTrust {
  let raw: unknown;
  try {
    raw = JSON.parse(text ?? "{}");
  } catch {
    // Nothing is trusted.
  }
  return { mcp: hashes(isObject(raw) ? raw.mcp : undefined) };
}
