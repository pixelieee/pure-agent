// The vocabulary every layer shares: messages, effort, usage, tool definitions and the events a model streams.
export type Effort = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** Effort levels, least thinking first. */
export const EFFORT_LEVELS: readonly Effort[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

/**
 * The level to send for `want` to a model that takes `levels`: `want` itself when it is among them
 * (or they are unknown or empty), else the highest level below it, else the lowest one.
 */
export function fitEffort(want: Effort, levels?: readonly string[]): Effort {
  const known = EFFORT_LEVELS.filter((l) => levels?.includes(l));
  if (!known.length || known.includes(want)) return want;
  return known.filter((l) => EFFORT_LEVELS.indexOf(l) <= EFFORT_LEVELS.indexOf(want)).at(-1) ?? known[0];
}

// ---------------------------------------------------------------------------
// Messages. The JSON shape is the Anthropic Messages format, so session logs written by any version load
// unchanged and the Anthropic adapter sends them as they are; the types are our own, so no vendor SDK type
// leaks into the API. Other adapters convert to and from their protocol.
// ---------------------------------------------------------------------------

export interface TextBlock {
  type: "text";
  text: string;
  citations?: unknown[] | null;
}

export interface ImageBlock {
  type: "image";
  source: { type: "base64"; media_type: string; data: string } | { type: "url"; url: string };
}

/**
 * Thinking. From Anthropic, `signature` is the API's; from another API it is `pure:<protocol>`, with any opaque
 * state after a second colon, and only that protocol sends it back.
 */
export interface ThinkingBlock {
  type: "thinking";
  thinking: string;
  signature: string;
}

export interface RedactedThinkingBlock {
  type: "redacted_thinking";
  data: string;
}

/**
 * A tool call. `signature` is what a non-Anthropic API wants back with the call (Gemini's thought signature), kept as in
 * `ThinkingBlock`: `pure:<protocol>:<opaque state>`. Only that protocol sends it back, and Chat Completions only to the
 * host that gave it.
 */
export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
  signature?: string;
}

export interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  content?: string | (TextBlock | ImageBlock)[];
  is_error?: boolean;
}

export type ContentBlock = TextBlock | ImageBlock | ThinkingBlock | RedactedThinkingBlock | ToolUseBlock | ToolResultBlock;

/** A message the model is sent: the conversation is a list of these. */
export interface Message {
  role: "user" | "assistant";
  content: string | ContentBlock[];
}

/**
 * A notice: context the harness adds to the conversation mid-session (an instruction file changed, a hook has
 * something to say). It travels as a text block in a user message, so the request prefix before it stays as it
 * was sent; it is not something the user said, so it never starts a turn. `source` names who added it.
 */
export function noticeBlock(text: string, source?: string): TextBlock {
  return { type: "text", text: `<notice${source ? ` source="${source}"` : ""}>\n${text}\n</notice>` };
}

/** Whether a block is a notice (see noticeBlock). */
export const isNotice = (b: ContentBlock): boolean => b.type === "text" && /^<notice[ >]/.test(b.text) && b.text.endsWith("\n</notice>");

/** What a user turn may carry: text, or blocks (text, images). */
export type Content = string | ContentBlock[];

/** Why the model stopped a turn. */
export type ModelStopReason = "end_turn" | "max_tokens" | "stop_sequence" | "tool_use" | "pause_turn" | "refusal" | "model_context_window_exceeded";

/** Token counts of one model turn, as the API reports them. */
export interface ModelUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/** One model turn, as the loop logs it. An API may add fields (and block types, such as fallbacks); they are kept as they came. */
export interface ModelMessage {
  id: string;
  type: "message";
  role: "assistant";
  model: string;
  content: ContentBlock[];
  stop_reason: ModelStopReason | null;
  stop_sequence?: string | null;
  usage: ModelUsage;
}

/** Earlier names, kept for source compatibility. */
export type MessageParam = Message;
export type ContentBlockParam = ContentBlock;

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** The JSON Schema subset used for tool inputs (also validated locally). */
export interface JSONSchema {
  type?: "object" | "string" | "integer" | "number" | "boolean" | "array" | "null";
  title?: string;
  description?: string;
  properties?: Record<string, JSONSchema>;
  required?: string[];
  /** false: no other keys; a schema: what other keys hold. */
  additionalProperties?: boolean | JSONSchema;
  items?: JSONSchema;
  minItems?: number;
  maxItems?: number;
  enum?: unknown[];
  const?: unknown;
  anyOf?: JSONSchema[];
  minimum?: number;
  maximum?: number;
  /** An annotation only: not checked. */
  format?: string;
}

/** A tool as a model sees it: a name, what it does, and the shape of its input. */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: JSONSchema;
}

/** What a provider streams while it samples a turn. */
export type ModelEvent =
  | { type: "text"; delta: string }
  | { type: "thinking"; delta: string }
  /**
   * A tool call is written whole and the reply goes on after it: for display, so nobody waits for a long call that follows. The
   * call itself comes with the message, and only that one is run: a reply that breaks off is sampled again. `index` counts the
   * calls of the reply from 0, in the order in which they begin.
   */
  | { type: "call_written"; index: number; name: string; input: unknown }
  /**
   * A piece of the arguments of a tool call, as they come: JSON that is not whole. For display, as a long call takes minutes. The
   * pieces with one `index` (as in `call_written`) make up the arguments, from the first on.
   */
  | { type: "call_writing"; index: number; name: string; delta: string }
  | { type: "retry"; reason: string };
