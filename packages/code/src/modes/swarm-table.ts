// The table of a swarm's workers: what each did and what it used. Shown when a task ends, and by /swarm.
import { safe } from "../common/terminal-text.js";
import { tokens } from "../config/providers.js";
import type { WorkerInfo } from "../session/swarm-files.js";

const count = (n: number): string => (n < 1000 ? String(n) : tokens(n));

/** What a worker that is queued waits for: those before it that are not done, else room. */
export function waitsFor(w: WorkerInfo, workers: readonly WorkerInfo[]): string {
  const open = (w.after ?? []).filter((name) => workers.some((o) => o.name === name && o.state !== "done"));
  return `waits for ${open.join(", ") || "room"}`;
}

/** The workers as a table: what each did and the tokens it took, then the total. */
export function swarmTable(workers: readonly WorkerInfo[]): string[] {
  const cells = (name: string, role: string, state: string, w: Pick<WorkerInfo, "turns" | "usage">) => [
    name,
    role,
    state,
    String(w.turns),
    count(w.usage.inputTokens + w.usage.cacheWriteTokens),
    count(w.usage.cacheReadTokens),
    count(w.usage.outputTokens),
  ];
  const total = { turns: 0, usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 } };
  for (const w of workers) {
    total.turns += w.turns;
    for (const k of Object.keys(total.usage) as (keyof typeof total.usage)[]) total.usage[k] += w.usage[k];
  }
  const rows = [
    ["worker", "role", "state", "turns", "new input", "cached", "output"],
    ...workers.map((w) => cells(w.name, safe(w.role), w.state === "queued" ? waitsFor(w, workers) : w.state, w)),
    ...(workers.length > 1 ? [cells("total", "", "", total)] : []),
  ];
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  // Words to the left, numbers to the right.
  return rows.map((r) =>
    r
      .map((cell, i) => (i < 3 ? cell.padEnd(widths[i]!) : cell.padStart(widths[i]!)))
      .join("  ")
      .trimEnd(),
  );
}
