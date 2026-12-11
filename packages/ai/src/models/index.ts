// The model catalog: what pure knows about models beyond what each API's model list reports. Data, not code:
// adapters and front ends look facts up here instead of keeping their own copies.
import type { BuiltinProvider } from "../registry.js";
import { DEFAULT_MODEL } from "./anthropic.js";

export { ANTHROPIC_EFFORTS, DEFAULT_MODEL, resolveModel } from "./anthropic.js";
export { contextWindowOf, effortsOf, reasoningModel } from "./openai.js";

/** Defaults, from probing each API (Dec 2026): OpenAI's named flagship; on Ark, DeepSeek V4 Pro. */
export const DEFAULT_MODELS: Record<BuiltinProvider, string | undefined> = {
  anthropic: DEFAULT_MODEL,
  openai: "gpt-6.2-astra",
  ark: "deepseek-v4-pro",
  "openai-compatible": undefined, // depends on the host: -m is required
};

/** "deepseek" for deepseek-v4-pro and volcengine/deepseek-v4.1-flash, "gpt" for gpt-6.2-sol: for grouping. */
export const familyOf = (id: string): string => /^[a-z]+/i.exec(id.split("/").pop() ?? id)?.[0].toLowerCase() ?? id;
