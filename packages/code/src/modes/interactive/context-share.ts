// How full the model's window is, for the status line.
import type { ContextUsage } from "@pure-agent/core";
import type { StatusInfo } from "@pure-agent/tui";

/**
 * The status line's context share: the part of the window in use, "~" while it is an estimate, yellow from 20,000
 * tokens before the point where the conversation is compacted and red past it.
 */
export function contextShare(u: ContextUsage | undefined): Pick<StatusInfo, "context" | "contextTone" | "contextEstimated"> {
  if (!u?.window || !u.tokens) return {};
  const tone = u.threshold === undefined ? undefined : u.tokens >= u.threshold ? "error" : u.tokens >= u.threshold - 20_000 ? "warning" : "muted";
  return { context: (100 * u.tokens) / u.window, ...(tone ? { contextTone: tone } : {}), ...(u.estimated ? { contextEstimated: true } : {}) };
}
