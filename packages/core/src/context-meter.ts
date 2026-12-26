// How large the next request is: what the API reported for the last one, plus an estimate of what came after.
import { estimateMessages, estimateTokens } from "@pure-agent/ai";
import { eventTokens, lastEpoch, reserveFor, type CompactionOptions, type ContextUsage } from "./compaction.js";
import type { LogEvent, Message, Tool } from "./types.js";

/** An agent's conversation as it is now: `log` and `messages` are its own arrays, which grow; only the agent writes to them. */
export interface Conversation {
  readonly log: readonly LogEvent[];
  readonly messages: readonly Message[];
  /** The system prompt in effect. */
  system(): string;
}

/** A request's size in tokens, and the part of it that is an estimate (all of it when not given). */
export type Size = { tokens: number; estimated?: number };

/** Measures one agent's conversation. */
export class ContextMeter {
  /** Estimated tokens of the tool definitions (they never change). */
  private toolTokens?: number;
  /** usage() for a log length (it is asked for at every frame of a TUI). */
  private memo?: { key: string; value: ContextUsage; estimated: number };

  /** `settings`: the compaction settings now; undefined when compaction is off, and the window is then unknown. */
  constructor(
    private readonly conversation: Conversation,
    private readonly tools: readonly Tool[],
    private readonly settings: () => CompactionOptions | undefined,
  ) {}

  /** Drop the cached measurement when the conversation is cleared. */
  reset(): void {
    this.memo = undefined;
  }

  /** The model's input window, when known. */
  window(): number | undefined {
    const w = this.settings()?.contextWindow;
    return typeof w === "function" ? w() : w;
  }

  /** Estimated tokens of a request with this system prompt and these messages, tools included. */
  estimate(system: string, messages: readonly Message[]): number {
    this.toolTokens ??= estimateTokens(
      JSON.stringify(this.tools.map((t) => ({ name: t.name, description: t.description, input_schema: t.inputSchema }))),
    );
    return estimateTokens(system) + estimateMessages(messages) + this.toolTokens;
  }

  /** How full the conversation is (see Agent.contextUsage()). */
  usage(): ContextUsage {
    return { ...this.measure().value };
  }

  /** The next request's size as usage() counts it, and how much of that is an estimate. */
  size(): Required<Size> {
    const m = this.measure();
    return { tokens: m.value.tokens, estimated: m.estimated };
  }

  private measure(): { value: ContextUsage; estimated: number } {
    const { log, messages } = this.conversation;
    const system = this.conversation.system();
    const window = this.window();
    const key = `${log.length}:${system.length}:${window}`;
    if (this.memo?.key === key) return this.memo;
    const from = lastEpoch(log) + 1;
    let last = -1;
    for (let i = log.length - 1; i >= from && last < 0; i--) {
      const e = log[i]!;
      if (e.type === "model_response" && e.message.stop_reason !== "refusal") last = i;
    }
    let tokens: number;
    let estimated: number;
    if (last < 0) tokens = estimated = this.estimate(system, messages);
    else {
      const u = (log[last] as Extract<LogEvent, { type: "model_response" }>).message.usage;
      estimated = 0;
      for (let i = last; i < log.length; i++) estimated += eventTokens(log[i]!);
      tokens = u.input_tokens + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + estimated;
    }
    const reserve = window ? (this.settings()?.reserveTokens ?? reserveFor(window)) : undefined;
    const value: ContextUsage = {
      tokens,
      estimated: last < 0,
      ...(window ? { window, threshold: Math.max(0, window - reserve!) } : {}),
    };
    this.memo = { key, value, estimated };
    return this.memo;
  }
}
