// What the fetch-based providers share: tool-call ids, foreign thinking blocks, and building the logged message.
import type { ContentBlockParam, MessageParam, ModelMessage } from "../types.js";

/**
 * Thinking from a non-Anthropic API is logged as a thinking block whose signature is `pure:<protocol>`, with
 * any opaque state after a second colon (`pure:responses:<encrypted reasoning>`). Each provider sends back only
 * its own; Anthropic never sees them.
 */
const FOREIGN = "pure:";

export const isForeign = (b: { type: string; signature?: unknown }): boolean =>
  b.type === "thinking" && typeof b.signature === "string" && b.signature.startsWith(FOREIGN);

/** The opaque state of a thinking block this protocol wrote, "" if it has none, undefined if not this protocol's. */
export function ownThinking(b: ContentBlockParam, protocol: string): string | undefined {
  if (b.type !== "thinking" || !b.signature.startsWith(`${FOREIGN}${protocol}`)) return undefined;
  const rest = b.signature.slice(FOREIGN.length + protocol.length);
  return rest === "" ? "" : rest.startsWith(":") ? rest.slice(1) : undefined;
}

/**
 * The id pure gives the n-th tool call (from 0) of a model turn. Turn numbers come from the history (assistant
 * messages so far), so ids are unique across the conversation even when a model reuses its own (kimi-k3 sends
 * `read_file_0` every turn). Results are matched by these ids, never by the provider's.
 */
export const callId = (messages: readonly MessageParam[], n: number): string =>
  `call_${messages.filter((m) => m.role === "assistant").length + 1}_${n}`;

/** Text of a tool result's content (a string, or text blocks). */
export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((b) => (b?.type === "text" ? [b.text as string] : [])).join("\n");
}

/** Index of the last user message that is not only tool results: where the current turn began. */
export function turnStart(messages: readonly MessageParam[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user" && !(Array.isArray(m.content) && m.content.length && m.content.every((b) => b.type === "tool_result"))) return i;
  }
  return 0;
}

/** Tool arguments as an object. Unparseable JSON is kept as a string field, so validation explains it. */
export function parseArgs(args: string): unknown {
  if (!args.trim()) return {};
  try {
    const v = JSON.parse(args);
    return v && typeof v === "object" && !Array.isArray(v) ? v : { arguments: v };
  } catch {
    return { invalid_json_arguments: args };
  }
}

/** One finished model turn, in the terms every protocol has. */
export interface Draft {
  id?: string;
  model: string;
  thinking: string;
  /** Opaque state to store with the thinking (encrypted reasoning). */
  thinkingState?: string;
  text: string;
  calls: { name: string; args: string }[];
  stop: "end_turn" | "max_tokens" | "refusal";
  /** Input tokens including cached ones; output tokens including reasoning. */
  usage: { input: number; output: number; cached: number };
}

/** The logged message (Anthropic shape) for a draft. */
export function toMessage(protocol: string, draft: Draft, messages: readonly MessageParam[]): ModelMessage {
  const content: unknown[] = [];
  if (draft.thinking || draft.thinkingState)
    content.push({ type: "thinking", thinking: draft.thinking, signature: `${FOREIGN}${protocol}${draft.thinkingState ? ":" + draft.thinkingState : ""}` });
  if (draft.text) content.push({ type: "text", text: draft.text, citations: null });
  draft.calls.forEach((c, n) => content.push({ type: "tool_use", id: callId(messages, n), name: c.name, input: parseArgs(c.args) }));
  return {
    id: draft.id ?? `msg_${Date.now().toString(36)}`,
    type: "message",
    role: "assistant",
    model: draft.model,
    content,
    // A cut-off turn may end in a half-written call: the loop then refuses to run it.
    stop_reason: draft.stop === "end_turn" && draft.calls.length ? "tool_use" : draft.stop,
    stop_sequence: null,
    usage: {
      input_tokens: Math.max(0, draft.usage.input - draft.usage.cached),
      output_tokens: draft.usage.output,
      cache_read_input_tokens: draft.usage.cached,
      cache_creation_input_tokens: 0,
    },
  } as unknown as ModelMessage;
}

/** "deepseek" for deepseek-v4-pro and volcengine/deepseek-v4.1-flash, "gpt" for gpt-6.2-sol: for grouping. */
export const familyOf = (id: string): string => /^[a-z]+/i.exec(id.split("/").pop() ?? id)?.[0].toLowerCase() ?? id;
