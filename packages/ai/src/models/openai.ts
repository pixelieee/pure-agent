// OpenAI model facts the API does not report: which models reason, their input limits and effort levels.
import type { Effort } from "../types.js";

/** The GPT-4 generation (gpt-4, gpt-4o, gpt-4.1, chatgpt-4o) and GPT-3.5 don't reason; o-series and gpt-5 on do. */
export const reasoningModel = (id: string) => !/^(gpt-4|gpt-3\.5|chatgpt-4)/.test(id);

/**
 * Input limits by model family, which /models does not report: what the API answered for an
 * over-long request (December 2026). The first match wins.
 */
const CONTEXT: [RegExp, number][] = [
  [/^gpt-(6|5\.[5-9])/, 922_000],
  [/^gpt-5\.4-(mini|nano)/, 272_000],
  [/^gpt-5\.4/, 922_000],
  [/^gpt-5/, 272_000],
  [/^gpt-4\.1/, 1_047_576],
  [/^(gpt-4o|chatgpt-4o)/, 128_000],
  [/^o[34]/, 200_000],
];
/** Tokens of input an OpenAI model accepts, from its family; undefined when unknown. */
export const contextWindowOf = (id: string): number | undefined => CONTEXT.find(([re]) => re.test(id))?.[1];

/**
 * Reasoning efforts by model family, which /models does not report either: the levels the API took
 * in one request per level (December 2026). `none` is left out; pure has no such level.
 */
const EFFORTS: [RegExp, Effort[]][] = [
  [/^gpt-5-pro/, ["high"]],
  [/^gpt-5\.\d+-pro/, ["medium", "high", "xhigh"]],
  [/^gpt-(6|5\.[6-9])/, ["low", "medium", "high", "xhigh", "max"]],
  [/^gpt-5\.[2-5]/, ["low", "medium", "high", "xhigh"]],
  [/^gpt-5\.1/, ["low", "medium", "high"]],
  [/^gpt-5/, ["minimal", "low", "medium", "high"]],
  [/^o\d/, ["low", "medium", "high"]],
];
/** Reasoning efforts an OpenAI model takes, from its family: none for a model that doesn't reason, undefined when unknown. */
export const effortsOf = (id: string): Effort[] | undefined => (reasoningModel(id) ? EFFORTS.find(([re]) => re.test(id))?.[1] : []);
