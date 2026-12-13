// A tools/call result as a tool output: text and images for the model, long text cut with the rest spilled.
import { ToolError, type ImageBlock, type TextBlock, type ToolOutput } from "@pure-agent/core";

/** Text kept inline; beyond it the output is cut and the whole text spilled. */
export const INLINE_CHARS = 20_000;
/** Images kept per result. */
export const MAX_IMAGES = 4;

/** The parts of a CallToolResult this reads (the SDK's type, loosely: servers send what they send). */
export interface CallResult {
  content?: { type: string; [k: string]: unknown }[];
  structuredContent?: unknown;
  isError?: boolean;
}

/** Saves a long output; returns where it went, for the model to read. */
export type Spill = (text: string) => Promise<string>;

/** Cut at most `n` UTF-16 units without splitting a surrogate pair. */
export function cutAt(s: string, n: number): string {
  if (s.length <= n) return s;
  const code = s.charCodeAt(n - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
}

function block(c: { type: string; [k: string]: unknown }): TextBlock | ImageBlock {
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  switch (c.type) {
    case "text":
      return { type: "text", text: str(c.text) };
    case "image":
      return { type: "image", source: { type: "base64", media_type: str(c.mimeType) || "image/png", data: str(c.data) } };
    case "audio":
      return { type: "text", text: `[audio (${str(c.mimeType) || "unknown type"}) not shown]` };
    case "resource_link":
      return { type: "text", text: `Resource: ${str(c.name) || str(c.uri)} <${str(c.uri)}>${c.description ? ` ${str(c.description)}` : ""}` };
    case "resource": {
      const r = (c.resource ?? {}) as Record<string, unknown>;
      return typeof r.text === "string"
        ? { type: "text", text: `Resource <${str(r.uri)}>:\n${r.text}` }
        : { type: "text", text: `[resource <${str(r.uri)}> (${str(r.mimeType) || "binary"}) not shown]` };
    }
    default:
      return { type: "text", text: `[${c.type} content not shown]` };
  }
}

/**
 * The output for the model. An error result throws ToolError with its text. Text over 20,000 characters is cut,
 * with the whole of it saved through `spill` when given; images past the fourth are dropped, with a note.
 */
export async function toOutput(result: CallResult, spill?: Spill): Promise<ToolOutput> {
  let blocks = (result.content ?? []).map(block);
  if (!blocks.length && result.structuredContent !== undefined) blocks = [{ type: "text", text: JSON.stringify(result.structuredContent, null, 2) }];
  let images = 0;
  blocks = blocks.flatMap((b): (TextBlock | ImageBlock)[] => {
    if (b.type !== "image") return [b];
    return ++images <= MAX_IMAGES ? [b] : images === MAX_IMAGES + 1 ? [{ type: "text", text: `[images after the ${MAX_IMAGES}th not shown]` }] : [];
  });
  const text = blocks.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
  if (result.isError === true) throw new ToolError(text || "The MCP tool reported an error.");
  if (text.length > INLINE_CHARS) {
    const where = spill ? await spill(text).catch(() => undefined) : undefined;
    const head = cutAt(text, INLINE_CHARS);
    const note = where
      ? `[output cut: the first ${head.length} of ${text.length} characters; all of it is in ${where}]`
      : `[output cut: the first ${head.length} of ${text.length} characters]`;
    const imgs = blocks.filter((b): b is ImageBlock => b.type === "image");
    return imgs.length ? [{ type: "text", text: `${head}\n${note}` }, ...imgs] : `${head}\n${note}`;
  }
  if (blocks.every((b) => b.type === "text")) return text;
  return blocks;
}
