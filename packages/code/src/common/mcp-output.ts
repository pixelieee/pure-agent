// Saving oversized MCP tool outputs under ~/.pure/mcp-output/: unique files, private permissions, and 7-day cleanup.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const MAX_CREATE_ATTEMPTS = 8;
const SPILL_NAME = /^\d{13}-[A-Za-z0-9][A-Za-z0-9_-]*-[A-Za-z0-9_-]*\.txt$/;

const cleanServer = (s: string): string =>
  s
    .replace(/[^A-Za-z0-9_-]/g, "_")
    .replace(/^[_-]+/, "")
    .slice(0, 32) || "server";
const cleanTool = (s: string): string => s.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64) || "_";

/** Remove regular MCP spill files older than `maxAgeMs` (default 7 days). Refuses linked roots and never throws. */
export async function pruneMcpOutput(dir: string, opts: { maxAgeMs?: number; now?: number } = {}): Promise<void> {
  const maxAgeMs = Math.max(0, opts.maxAgeMs ?? DEFAULT_MAX_AGE_MS);
  const now = opts.now ?? Date.now();
  let entries: fs.Dirent[];
  try {
    const root = await fs.promises.lstat(dir);
    if (root.isSymbolicLink() || !root.isDirectory()) return;
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!SPILL_NAME.test(entry.name) || entry.isSymbolicLink() || entry.isDirectory()) continue;
    const full = path.join(dir, entry.name);
    try {
      const stat = await fs.promises.lstat(full);
      if (stat.isFile() && now - stat.mtimeMs > maxAgeMs) await fs.promises.unlink(full);
    } catch {
      // Gone already, busy, or unreadable: try again on a later sweep.
    }
  }
}

/** Create an async spill handler that writes unique private files and sweeps expired ones in the background. */
export function createMcpSpill(
  dir: string,
  opts: { maxAgeMs?: number; sweepIntervalMs?: number; now?: () => number; randomId?: () => string } = {},
): ((text: string, where: { server: string; tool: string }) => Promise<string>) & { flush(): Promise<void> } {
  const nowFn = opts.now ?? Date.now;
  const randomId = opts.randomId ?? (() => randomBytes(4).toString("hex"));
  const sweepIntervalMs = Math.max(0, opts.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS);
  let lastSweepAt = Number.NEGATIVE_INFINITY;
  let sweeping: Promise<void> | undefined;

  const spill = async (text: string, where: { server: string; tool: string }): Promise<string> => {
    await fs.promises.mkdir(dir, { recursive: true, mode: 0o700 });
    const stamp = Math.max(0, Math.trunc(nowFn()));
    const prefix = `${stamp}-${cleanServer(where.server)}-${cleanTool(where.tool)}`;
    let file = "";
    for (let attempt = 0; attempt < MAX_CREATE_ATTEMPTS; attempt++) {
      const suffix =
        randomId()
          .replace(/[^A-Za-z0-9_-]/g, "_")
          .slice(0, 16) || randomBytes(4).toString("hex");
      file = path.join(dir, `${prefix}-${suffix}.txt`);
      try {
        await fs.promises.writeFile(file, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST" && attempt + 1 < MAX_CREATE_ATTEMPTS) continue;
        throw err;
      }
    }
    const now = nowFn();
    if (!sweeping && now - lastSweepAt >= sweepIntervalMs) {
      lastSweepAt = now;
      const run = pruneMcpOutput(dir, { maxAgeMs: opts.maxAgeMs, now }).finally(() => {
        if (sweeping === run) sweeping = undefined;
      });
      sweeping = run;
    }
    return file;
  };

  return Object.assign(spill, { flush: async () => void (await sweeping) });
}
