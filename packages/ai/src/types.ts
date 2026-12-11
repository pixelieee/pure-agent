// The vocabulary every layer shares: messages, effort, usage, tool definitions and the events a model streams.
import type Anthropic from "@anthropic-ai/sdk";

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
export type MessageParam = Anthropic.Beta.BetaMessageParam;
export type ContentBlockParam = Anthropic.Beta.BetaContentBlockParam;
export type ModelMessage = Anthropic.Beta.BetaMessage;
export type ToolUseBlock = Anthropic.Beta.BetaToolUseBlock;
export type ToolResultBlockParam = Anthropic.Beta.BetaToolResultBlockParam;
export type Content = string | ContentBlockParam[];

export interface Usage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/** The JSON Schema subset used for tool inputs (also validated locally). */
export interface JSONSchema {
  type?: "object" | "string" | "integer" | "number" | "boolean" | "array";
  description?: string;
  properties?: Record<string, JSONSchema>;
  required?: string[];
  items?: JSONSchema;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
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
  | { type: "retry"; reason: string };
