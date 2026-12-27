// A token estimate that needs no tokenizer: close enough to plan around, and corrected by the usage APIs report.
import type { ContentBlock, Message } from "./types.js";

/** Han, kana, hangul and full-width forms: about one token each in every tokenizer we use. */
const CJK = /[぀-ヿ㐀-䶿一-鿿豈-﫿가-힯＀-￯]/g;
/** An image, whatever its size: the figure other agents use (Cline, Alma). */
export const IMAGE_TOKENS = 1600;
/** Per message: role and separators. */
const MESSAGE_TOKENS = 4;

const encoder = new TextEncoder();

function textTokens(s: string): number {
  if (!s) return 0;
  let cjk = 0;
  const rest = s.replace(CJK, () => {
    cjk++;
    return "";
  });
  return cjk + Math.ceil(encoder.encode(rest).length / 4);
}

function blockTokens(b: ContentBlock): number {
  switch (b.type) {
    case "text":
      return textTokens(b.text);
    case "image":
      return IMAGE_TOKENS;
    case "thinking":
      return textTokens(b.thinking);
    case "redacted_thinking":
      return textTokens(b.data);
    case "tool_use":
      return textTokens(b.name) + textTokens(JSON.stringify(b.input ?? {})) + textTokens(b.signature ?? "");
    case "tool_result":
      return typeof b.content === "string" ? textTokens(b.content) : (b.content ?? []).reduce((n, c) => n + blockTokens(c), 0);
    default:
      return textTokens(JSON.stringify(b));
  }
}

/**
 * Estimated tokens of text or content blocks: one per CJK, kana or hangul character, UTF-8 bytes / 4 for the rest,
 * 1,600 per image. Counting characters / 4 undercounts Chinese several times over.
 */
export function estimateTokens(x: string | readonly ContentBlock[]): number {
  return typeof x === "string" ? textTokens(x) : x.reduce((n, b) => n + blockTokens(b), 0);
}

/** Estimated tokens of messages, as estimateTokens() counts them, plus a few per message. */
export function estimateMessages(messages: readonly Message[]): number {
  return messages.reduce((n, m) => n + MESSAGE_TOKENS + estimateTokens(m.content), 0);
}
