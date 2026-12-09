import type Anthropic from "@anthropic-ai/sdk";
import type { LogEvent, MessageParam } from "./types.js";

/** Apply one log event to the model-visible conversation (in place). */
export function apply(messages: MessageParam[], ev: LogEvent): void {
  switch (ev.type) {
    case "user":
      messages.push({ role: "user", content: ev.content });
      break;
    case "model_response":
      // A refused turn is logged (it happened) but not shown to the model again:
      // it may contain a half-written tool call.
      if (ev.message.stop_reason !== "refusal") messages.push({ role: "assistant", content: ev.message.content });
      break;
    case "tool_result": {
      const block: Anthropic.Beta.BetaToolResultBlockParam = {
        type: "tool_result",
        tool_use_id: ev.id,
        content: ev.output,
        ...(ev.isError ? { is_error: true } : {}),
      };
      const last = messages.at(-1);
      // All results of one turn go into a single user message.
      if (last?.role === "user" && Array.isArray(last.content) && last.content.every((b) => b.type === "tool_result")) {
        last.content.push(block);
      } else {
        messages.push({ role: "user", content: [block] });
      }
      break;
    }
  }
}

/** The conversation the model sees, derived from the log. */
export function fold(log: readonly LogEvent[]): MessageParam[] {
  const messages: MessageParam[] = [];
  for (const ev of log) apply(messages, structuredClone(ev));
  return messages;
}

/** Serialize a log as JSON Lines. */
export const toJSONL = (log: readonly LogEvent[]) => log.map((e) => JSON.stringify(e)).join("\n") + (log.length ? "\n" : "");

/** Parse a JSON Lines log. */
export const fromJSONL = (text: string): LogEvent[] =>
  text
    .split(/\r?\n/)
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as LogEvent);
