// The blocks of a user message: how one with pictures is put together, and which text in it is the user's.
import { type Content, type ContentBlock, type ImageBlock, isNotice } from "@pure-agent/ai";

/** What a message sent in plan mode ends with, where plan mode runs no command (see modes/permission-mode.ts). */
export const PLAN_NOTE = "(Plan mode is on: investigate and propose a plan. Edits and commands are denied until the user leaves plan mode.)";
/** The same where it runs the commands that only read. */
export const PLAN_NOTE_READS =
  "(Plan mode is on: investigate and propose a plan. Until the user leaves plan mode, edits are denied, and so are shell commands, except " +
  "those that only read files in the working directory: ls, cat, head, tail, grep, rg, find, wc, sort and the like.)";
const PLAN_NOTES = [PLAN_NOTE, PLAN_NOTE_READS];

/** The first text in a message that the user wrote, not one that pure put beside it; "" when there is none. */
export function ownText(content: Content): string {
  if (typeof content === "string") return content;
  for (const b of content) if (b.type === "text" && b.text.trim() && !PLAN_NOTES.includes(b.text) && !isNotice(b)) return b.text;
  return "";
}

/** Text and pictures as blocks for the model: the pictures first, and no empty text. */
export const blocksOf = (text: string, images: readonly ImageBlock[]): ContentBlock[] => [
  ...images,
  ...(text.trim() || !images.length ? [{ type: "text" as const, text }] : []),
];
