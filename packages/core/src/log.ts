import { isNotice, noticeBlock, type TextBlock, type ToolResultBlock } from "@pure-agent/ai";
import { catalogChange } from "./deferred.js";
import { renderChange } from "./instructions.js";
import type { LogEvent, Message, ToolOutput } from "./types.js";

/** Apply one log event to the model-visible conversation (in place). */
export function apply(messages: Message[], ev: LogEvent): void {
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
      const block: ToolResultBlock = {
        type: "tool_result",
        tool_use_id: ev.id,
        content: ev.output,
        ...(ev.isError ? { is_error: true } : {}),
      };
      const last = messages.at(-1);
      // All results of one turn go into a single user message, ahead of any notices (a hook's context) in it.
      if (last?.role === "user" && Array.isArray(last.content) && last.content.every((b) => b.type === "tool_result" || isNotice(b))) {
        const firstNotice = last.content.findIndex((b) => b.type !== "tool_result");
        last.content.splice(firstNotice < 0 ? last.content.length : firstNotice, 0, block);
      } else {
        messages.push({ role: "user", content: [block] });
      }
      break;
    }
    case "notice":
      addNotice(messages, noticeBlock(ev.content, ev.source));
      break;
    case "instructions":
      // The start snapshot lives in the system prompt (see Agent); a change is a notice.
      if (ev.reason === "change") addNotice(messages, noticeBlock(renderChange(ev), "instructions"));
      break;
    case "catalog": {
      // Likewise: the start catalog is in the system prompt; a change is a notice.
      const text = ev.reason === "change" ? catalogChange(ev) : "";
      if (text) addNotice(messages, noticeBlock(text, "tools"));
      break;
    }
    case "hook":
      // A hook's context, and a Stop hook's reason to keep going, reach the model as notices.
      if (ev.event === "Stop" && ev.block) addNotice(messages, noticeBlock(ev.block, "hook"));
      if (ev.context) addNotice(messages, noticeBlock(ev.context, "hook"));
      break;
  }
}

/**
 * Into the last user message when there is one (the prompt, or this turn's tool results: not yet sent), so every
 * message already sent stays as it was; after an assistant turn, a user message of its own.
 */
function addNotice(messages: Message[], block: TextBlock): void {
  const last = messages.at(-1);
  if (last?.role !== "user") messages.push({ role: "user", content: [block] });
  else if (typeof last.content === "string") last.content = [{ type: "text", text: last.content }, block];
  else last.content.push(block);
}

/** A tool output as text, for display: text blocks joined by newlines, an "[image]" line per image. */
export const outputText = (output: ToolOutput): string =>
  typeof output === "string" ? output : output.map((b) => (b.type === "text" ? b.text : "[image]")).join("\n");

/** The conversation the model sees, derived from the log. */
export function fold(log: readonly LogEvent[]): Message[] {
  const messages: Message[] = [];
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
