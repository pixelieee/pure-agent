// Token counts: what a run and its sub-agents used.
import type { AgentEvent, Usage } from "./types.js";

/** No tokens yet. */
export const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

/** Add the tokens an event records (a model response, a compaction) to `into`. */
export function spentBy(e: AgentEvent, into: Usage): void {
  const u =
    e.type === "model_response"
      ? {
          inputTokens: e.message.usage.input_tokens,
          outputTokens: e.message.usage.output_tokens,
          cacheReadTokens: e.message.usage.cache_read_input_tokens ?? 0,
          cacheWriteTokens: e.message.usage.cache_creation_input_tokens ?? 0,
        }
      : e.type === "compaction"
        ? e.usage
        : undefined;
  if (u) for (const k of Object.keys(into) as (keyof Usage)[]) into[k] += u[k];
}
