// Token counts: what a run and its sub-agents used.
import type { AgentEvent, ModelMessage, Usage } from "./types.js";

/** No tokens yet. */
export const emptyUsage = (): Usage => ({ inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });

/** The tokens of a model response, as the API reports them. */
export function usageOf({ usage }: ModelMessage): Usage {
  return {
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
  };
}

/** Add `u` to `into`, in place. */
export function addUsage(u: Usage, into: Usage): void {
  for (const k of Object.keys(into) as (keyof Usage)[]) into[k] += u[k];
}

/** Add the tokens an event records (a model response, a compaction) to `into`, in place. */
export function spentBy(e: AgentEvent, into: Usage): void {
  const u = e.type === "model_response" ? usageOf(e.message) : e.type === "compaction" ? e.usage : undefined;
  if (u) addUsage(u, into);
}
