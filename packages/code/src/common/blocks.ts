// A message with pictures, as the blocks that the model gets.
import type { ContentBlock, ImageBlock } from "@pure-agent/ai";

/** Text and pictures as blocks for the model: the pictures first, and no empty text. */
export const blocksOf = (text: string, images: readonly ImageBlock[]): ContentBlock[] => [
  ...images,
  ...(text.trim() || !images.length ? [{ type: "text" as const, text }] : []),
];
