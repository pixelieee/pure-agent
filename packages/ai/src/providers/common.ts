// What the fetch-based providers share: tool-call ids, state that belongs to one API, and building the logged message.
import {
  isNotice,
  type ContentBlock,
  type ImageBlock,
  type Message,
  type ModelEvent,
  type ModelMessage,
  type ThinkingBlock,
  type ToolUseBlock,
} from "../types.js";

/**
 * Thinking from a non-Anthropic API is logged as a thinking block whose signature is `pure:<protocol>`, with
 * any opaque state after a second colon (`pure:responses:<encrypted reasoning>`). Each provider sends back only
 * its own; Anthropic never sees them. A tool call's `signature` works the same way.
 */
const FOREIGN = "pure:";

const sign = (protocol: string, state = ""): string => `${FOREIGN}${protocol}${state && `:${state}`}`;

/** Whether a block carries another API's signature: thinking that it wrote, or a call with state of its own. */
export const isForeign = (b: ContentBlock): b is ThinkingBlock | ToolUseBlock =>
  (b.type === "thinking" || b.type === "tool_use") && !!b.signature?.startsWith(FOREIGN);

/** The opaque state in the signature of a block that this protocol wrote, "" if it has none, undefined if not this protocol's. */
export function ownState(b: ThinkingBlock | ToolUseBlock, protocol: string): string | undefined {
  const mark = sign(protocol);
  if (!b.signature?.startsWith(mark)) return undefined;
  const rest = b.signature.slice(mark.length);
  return rest === "" ? "" : rest.startsWith(":") ? rest.slice(1) : undefined;
}

function maxCallTurn(messages: readonly Message[]): bigint {
  let max = 0n;
  for (const m of messages) {
    if (!Array.isArray(m.content)) continue;
    for (const b of m.content) {
      if (b.type !== "tool_use" && b.type !== "tool_result") continue;
      const match = /^call_(\d+)_\d+$/.exec(b.type === "tool_use" ? b.id : b.tool_use_id);
      if (!match) continue;
      const turn = BigInt(match[1]);
      if (turn > max) max = turn;
    }
  }
  return max;
}

/** ID of the zero-based call n. A compacted history may retain calls from turns beyond its assistant count. */
export function callId(messages: readonly Message[], n: number, turn?: number): string {
  const assistants = BigInt(messages.filter((m) => m.role === "assistant").length);
  const floor = typeof turn === "number" && Number.isSafeInteger(turn) && turn > 0 ? BigInt(turn) : 0n;
  const last = maxCallTurn(messages);
  const next = (last > assistants ? last : assistants) + 1n;
  return `call_${next < floor ? floor : next}_${n}`;
}

/** Text of a tool result's content (a string, or text blocks). */
export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.flatMap((b) => (b?.type === "text" ? [b.text as string] : [])).join("\n");
}

/** Base64 images in a tool result's content (APIs here take images only inline). */
export const resultImages = (content: unknown): ImageBlock[] =>
  Array.isArray(content) ? content.filter((b): b is ImageBlock => b?.type === "image" && b.source?.type === "base64") : [];

/**
 * A tool result for an API whose tool outputs are text only: its text, with a placeholder per image. The images
 * themselves follow in the next user message, introduced by `imageLead`.
 */
export function resultTextWithImages(content: unknown): string {
  const n = resultImages(content).length;
  return [resultText(content), ...Array.from({ length: n }, () => "[image]")].filter(Boolean).join("\n");
}

export const imageLead = (toolUseId: string): string => `Images from tool result ${toolUseId}:`;

/** Index of the last user message that is not only tool results and notices: where the current turn began. */
export function turnStart(messages: readonly Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const continues = Array.isArray(m.content) && m.content.length && m.content.every((b) => b.type === "tool_result" || isNotice(b));
    if (m.role === "user" && !continues) return i;
  }
  return 0;
}

/** The one field of the input of a call whose arguments were not valid JSON: their text. */
const NOT_JSON = "invalid_json_arguments";

/** Tool arguments as an object. Text that is not JSON is kept in a field of its own (see brokenArguments). */
export function parseArgs(args: string): unknown {
  if (!args.trim()) return {};
  try {
    const v = JSON.parse(args);
    return v && typeof v === "object" && !Array.isArray(v) ? v : { arguments: v };
  } catch {
    return { [NOT_JSON]: args };
  }
}

/** Why the arguments of a call are not valid JSON, in the parser's words; undefined when they are. */
export function brokenArguments(input: unknown): string | undefined {
  const text = (input as Record<string, unknown> | null | undefined)?.[NOT_JSON];
  if (typeof text !== "string" || Object.keys(input as object).length !== 1) return undefined;
  try {
    JSON.parse(text);
    return undefined;
  } catch (err) {
    return (err as Error).message;
  }
}

/** A call while it comes in. */
export interface ComingCall {
  /** Its number within the reply, from 0, in the order in which the calls begin: the same in each format. */
  index: number;
  name: string;
  args: string;
  state?: string;
  /** The end of `args` that was not told of yet. By itself: to cut it from `args` costs the whole length for each piece. */
  untold: string;
}

export const comingCall = (index: number, name = ""): ComingCall => ({ index, name, args: "", untold: "" });

/**
 * The event for a call after which the reply goes on: asked for when the next call begins, or another item where a format
 * has them. None when its arguments are no whole JSON, or are not there: a host may begin several calls before it sends the
 * arguments of the first.
 */
export function written(call: ComingCall | undefined): ModelEvent[] {
  if (!call?.name || !call.args.trim()) return [];
  const input = parseArgs(call.args);
  return brokenArguments(input) === undefined ? [{ type: "call_written", index: call.index, name: call.name, input }] : [];
}

/**
 * Adds a piece to a call's arguments and gives the event for it. None before the call's name is there; the first one then has
 * all that came until then.
 */
export function writing(call: ComingCall, piece: string | null | undefined): ModelEvent[] {
  // Some hosts send null for none.
  call.args += piece ?? "";
  call.untold += piece ?? "";
  const delta = call.untold;
  if (!call.name || !delta) return [];
  call.untold = "";
  return [{ type: "call_writing", index: call.index, name: call.name, delta }];
}

/** One finished model turn, in the terms every protocol has. */
export interface Draft {
  id?: string;
  model: string;
  thinking: string;
  /** Opaque state to store with the thinking (encrypted reasoning). */
  thinkingState?: string;
  text: string;
  /** `state`: opaque, to store with the call. */
  calls: { name: string; args: string; state?: string }[];
  stop: "end_turn" | "max_tokens" | "refusal";
  /** Input tokens including cached ones; output tokens including reasoning. */
  usage: { input: number; output: number; cached: number };
}

/** The logged message (Anthropic shape) for a draft. */
export function toMessage(protocol: string, draft: Draft, messages: readonly Message[], turn?: number): ModelMessage {
  const content: unknown[] = [];
  if (draft.thinking || draft.thinkingState)
    content.push({
      type: "thinking",
      thinking: draft.thinking,
      signature: sign(protocol, draft.thinkingState),
    });
  if (draft.text) content.push({ type: "text", text: draft.text, citations: null });
  draft.calls.forEach((c, n) =>
    content.push({
      type: "tool_use",
      id: callId(messages, n, turn),
      name: c.name,
      input: parseArgs(c.args),
      ...(c.state ? { signature: sign(protocol, c.state) } : {}),
    }),
  );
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
