// Saving oversized MCP tool outputs under ~/.pure/mcp-output/: unique files, private permissions, and bounded retention.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_FILES = 200;
const DEFAULT_GRACE_MS = 10 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_MAX_DELETE = 500;
const MAX_TOOL_PART = 64;
const MAX_CREATE_ATTEMPTS = 8;

const SERVER_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const TOOL_SEGMENT = /^[A-Za-z0-9_-]{1,64}$/;
const LEGACY_TOOL = /^[A-Za-z0-9_-]*$/;

/** Tool identity attached to a spilled MCP output. */
export interface McpSpillTarget {
  server: string;
  tool: string;
}

/** O(1) rotation cursor remembered across sweeps to advance past persistently failing unlinks. */
export interface PruneCursor {
  mtimeMs: number;
  name: string;
}

/** Options for a single retention sweep of an MCP output spill directory. */
export interface PruneMcpOutputOptions {
  /** Delete spill files older than this many ms (default: 7 days). */
  maxAgeMs?: number;
  /** Keep at most this many spill files, evicting oldest first (default: 200). */
  maxFiles?: number;
  /** Protect files newer than this from count-cap eviction (default: 10 minutes, clamped to maxAgeMs). */
  graceMs?: number;
  /** Maximum unlink attempts in one sweep pass (default: 500). */
  maxDelete?: number;
  /** Basenames that must never be deleted during this sweep. */
  keep?: ReadonlySet<string>;
  /** Cursor from the previous sweep; resumes after this candidate and wraps circularly. */
  cursor?: PruneCursor | null;
  /** Current epoch ms (default: `Date.now()`). */
  now?: number;
}

/** Options for `createMcpSpill`. */
export interface McpSpillOptions extends Pick<PruneMcpOutputOptions, "maxAgeMs" | "maxFiles" | "graceMs" | "maxDelete"> {
  /** Minimum interval in ms between automatic sweeps (default: 5 minutes). */
  sweepIntervalMs?: number;
  /** Clock source returning epoch ms (default: `Date.now`). */
  now?: () => number;
  /** Random suffix generator (default: 8 lowercase hex chars). */
  randomId?: () => string;
}

/** Callable async spill handler with `flush()` to await any in-progress background sweep. */
export interface McpSpill {
  (text: string, where: McpSpillTarget): Promise<string>;
  /** Resolves once any currently running background retention sweep has settled. */
  flush(): Promise<void>;
}

const isValidServerSegment = (value: string): boolean => SERVER_SEGMENT.test(value) && !value.includes("__") && !value.endsWith("_");
const sanitizeTool = (value: string): string => value.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, MAX_TOOL_PART) || "_";
const isRealDirStat = (stat: fs.Stats): boolean => !stat.isSymbolicLink() && stat.isDirectory();
const compareAsc = (a: PruneCursor, b: PruneCursor): number => a.mtimeMs - b.mtimeMs || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

function sanitizeServer(value: string): string {
  const cleaned = value
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^[_-]+/, "")
    .slice(0, 32)
    .replace(/_+$/, "");
  return isValidServerSegment(cleaned) ? cleaned : "server";
}

function hasValidSplit(rest: string, toolRe: RegExp): boolean {
  for (let i = rest.indexOf("-"); i !== -1; i = rest.indexOf("-", i + 1)) {
    if (i > 32) break;
    if (isValidServerSegment(rest.slice(0, i)) && toolRe.test(rest.slice(i + 1))) return true;
  }
  return false;
}

function isSpillFile(name: string): boolean {
  const fresh = /^\d{13,}-([A-Za-z0-9_-]+)-[0-9a-f]{8}\.txt$/.exec(name);
  if (fresh && hasValidSplit(fresh[1], TOOL_SEGMENT)) return true;
  const legacy = /^\d{13,}-([A-Za-z0-9_-]+)\.txt$/.exec(name);
  return legacy !== null && hasValidSplit(legacy[1], LEGACY_TOOL);
}

async function ensureRealDir(dir: string): Promise<void> {
  try {
    if (isRealDirStat(await fs.promises.lstat(dir))) return;
    throw new Error("mcp-output path must be a real directory");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
  }
  await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
  if (!isRealDirStat(await fs.promises.lstat(dir))) throw new Error("mcp-output path must be a real directory");
}

/**
 * Remove expired and excess MCP spill files in `dir`. Refuses linked/non-directory roots, only deletes
 * regular files matching the spill filename grammar (never follows symlinks or removes directories or
 * unrelated files), advances circularly past persistently failing unlinks via an O(1) cursor, and never throws.
 */
export async function pruneMcpOutput(dir: string, opts: PruneMcpOutputOptions = {}): Promise<PruneCursor | null> {
  const maxAgeMs = Math.max(0, opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
  const maxFiles = Math.max(0, opts.maxFiles ?? DEFAULT_MAX_FILES);
  const graceMs = Math.max(0, opts.graceMs ?? Math.min(DEFAULT_GRACE_MS, maxAgeMs));
  const maxDelete = Math.max(0, opts.maxDelete ?? DEFAULT_MAX_DELETE);
  const { keep, cursor: prev = null, now = Date.now() } = opts;

  let entries: fs.Dirent[];
  try {
    if (!isRealDirStat(await fs.promises.lstat(dir))) return prev;
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return prev;
  }

  const files: { name: string; full: string; mtimeMs: number }[] = [];
  for (const entry of entries) {
    if (!isSpillFile(entry.name) || entry.isSymbolicLink() || entry.isDirectory()) continue;
    const full = path.join(dir, entry.name);
    try {
      const stat = await fs.promises.lstat(full);
      if (stat.isFile()) files.push({ name: entry.name, full, mtimeMs: stat.mtimeMs });
    } catch {
      // Gone already or unreadable: leave for a later sweep.
    }
  }

  files.sort((a, b) => -compareAsc(a, b));
  const eligible: { name: string; full: string; mtimeMs: number }[] = [];
  let kept = 0;
  for (const file of files) {
    const ageMs = now - file.mtimeMs;
    if (keep?.has(file.name)) kept++;
    else if (ageMs > maxAgeMs) eligible.push(file);
    else if (kept < maxFiles || ageMs < graceMs) kept++;
    else eligible.push(file);
  }

  if (!eligible.length) return null;
  eligible.sort(compareAsc);
  const count = Math.min(maxDelete, eligible.length);
  if (count === 0) return prev;

  const after = prev ? eligible.findIndex((f) => compareAsc(f, prev) > 0) : 0;
  const start = after === -1 ? 0 : after;
  let failed = 0;
  let last: PruneCursor | null = null;
  for (let i = 0; i < count; i++) {
    const file = eligible[(start + i) % eligible.length];
    last = { mtimeMs: file.mtimeMs, name: file.name };
    try {
      await fs.promises.unlink(file.full);
    } catch {
      failed++;
    }
  }
  return failed === 0 && count === eligible.length ? null : last;
}

/**
 * Create an async spill handler for `McpHub` that writes each oversized output to a unique private
 * file under `dir` (`0o700` dir, `0o600` file, exclusive create) and runs throttled background pruning.
 */
export function createMcpSpill(dir: string, opts: McpSpillOptions = {}): McpSpill {
  const nowFn = opts.now ?? Date.now;
  const randomId = opts.randomId ?? (() => randomBytes(4).toString("hex"));
  const sweepIntervalMs = Math.max(0, opts.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
  const inFlight = new Map<string, number>();
  let cursor: PruneCursor | null = null;
  let lastSweepAt = Number.NEGATIVE_INFINITY;
  let sweeping: Promise<void> | undefined;

  const hold = (name: string): void => void inFlight.set(name, (inFlight.get(name) ?? 0) + 1);
  const release = (name: string): void => {
    const count = (inFlight.get(name) ?? 0) - 1;
    if (count > 0) inFlight.set(name, count);
    else inFlight.delete(name);
  };

  const spill = async (text: string, where: McpSpillTarget): Promise<string> => {
    await ensureRealDir(dir);
    const stamp = Math.max(0, Math.trunc(nowFn()));
    const server = sanitizeServer(where.server);
    const tool = sanitizeTool(where.tool);

    let name = "";
    let file = "";
    for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt++) {
      name = `${stamp}-${server}-${tool}-${sanitizeTool(randomId())}.txt`;
      file = path.join(dir, name);
      hold(name);
      try {
        await fs.promises.writeFile(file, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
        break;
      } catch (err) {
        release(name);
        if ((err as NodeJS.ErrnoException).code === "EEXIST" && attempt + 1 < MAX_CREATE_ATTEMPTS) continue;
        throw err;
      }
    }

    try {
      const now = nowFn();
      if (!sweeping && now - lastSweepAt >= sweepIntervalMs) {
        lastSweepAt = now;
        const { maxAgeMs, maxFiles, graceMs, maxDelete } = opts;
        const run = pruneMcpOutput(dir, { maxAgeMs, maxFiles, graceMs, maxDelete, keep: new Set(inFlight.keys()), cursor, now })
          .then((next) => {
            cursor = next;
          })
          .catch(() => {})
          .finally(() => {
            if (sweeping === run) sweeping = undefined;
          });
        sweeping = run;
      }
    } finally {
      release(name);
    }
    return file;
  };

  return Object.assign(spill, { flush: async () => void (await sweeping) });
}
