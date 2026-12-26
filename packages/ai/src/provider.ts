// The seam between the loop and a model API. The loop speaks one message format (Anthropic Messages, which is
// also the log format); a provider turns that into its own protocol and its answer back into a ModelMessage.
import type { Effort, Message, ModelEvent, ModelMessage, ToolDefinition } from "./types.js";

/** One model turn, as the loop asks for it. */
export interface ModelRequest {
  model: string;
  system: string;
  /** The conversation so far: fold(log). */
  messages: Message[];
  /**
   * One key per conversation: OpenAI routes requests with the same key to the same prompt cache, so the shared
   * prefix is found more often (prompt_cache_key). Sent to OpenAI's own API only.
   */
  cacheKey?: string;
  /** One-based model turn across compactions, when tracked by the caller. Used locally for tool call IDs. */
  turn?: number;
  tools: readonly ToolDefinition[];
  /** Max output tokens for this turn. */
  maxTokens: number;
  effort: Effort;
  /** Stream thinking as `thinking` events (where the API exposes it). */
  showThinking: boolean;
  /** Let the API retry a refusal on a fallback model (where the API has that). */
  fallbacks: boolean;
  /**
   * "none": the model may not call tools this turn. The tool definitions are sent unchanged, so the cached prefix
   * holds (Anthropic re-reads the messages once, as a tool_choice change invalidates their cache).
   */
  toolChoice?: "none";
}

export interface SampleContext {
  signal: AbortSignal;
  /** Streaming progress: `text`, `thinking`, `retry`. */
  emit(event: ModelEvent): void;
}

/** A model a provider offers, for pickers. Fields the API doesn't report are left out. */
export interface ModelInfo {
  id: string;
  provider: string;
  name?: string;
  /** Vendor or family, for grouping ("deepseek", "glm", "gpt"). */
  family?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  /** Effort levels the model accepts, when the API says. */
  efforts?: string[];
  /** False for a model that doesn't reason (no effort setting, no thinking). */
  reasoning?: boolean;
  /** Release time, seconds since the epoch, when the API says. */
  created?: number;
}

/** A recording to write down. */
export interface Recording {
  data: Uint8Array;
  /** One of `AUDIO_ENDINGS`, such as "audio/webm"; what follows a ";" doesn't matter. */
  mediaType: string;
  /** The speech model, by the provider's own id. */
  model: string;
}

export interface Provider {
  /** "anthropic", "openai", or a name the user gave their own provider. */
  readonly name: string;
  /**
   * Run one model turn: stream text and thinking through `ctx.emit`, resolve with the whole message.
   * Throw on failure. An error with `retryable: true` makes the loop retry the turn; `retries` on it, the requests
   * already sent again here, count against the loop's limit (see ProviderError).
   */
  sample(request: ModelRequest, ctx: SampleContext): Promise<ModelMessage>;
  /** Models from the API's model list, when it has one. */
  listModels?(signal?: AbortSignal): Promise<ModelInfo[]>;
  /** The words of a recording, where the API has speech to text; "" when nothing is said. */
  transcribe?(recording: Recording, signal: AbortSignal): Promise<string>;
  /** Open a connection ahead of the first call, so it starts warm. Never throws. */
  warm?(): Promise<void>;
}
