// Claude model facts: the default model, the short aliases, and the effort levels the API takes.

/** The model an agent uses when none is given. */
export const DEFAULT_MODEL = "claude-opus-5-5";

/** Effort levels Claude takes, least first. Claude has no minimal level: low is the least. */
export const ANTHROPIC_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;

const ALIASES: Record<string, string> = {
  opus: "claude-opus-5-5",
  sonnet: "claude-sonnet-5-5",
  haiku: "claude-haiku-5-5",
  fable: "claude-fable-5-2",
};
/** A model id, with the aliases opus, sonnet, haiku and fable mapped to the current ids. */
export function resolveModel(id: string): string {
  const alias = id.trim().toLowerCase();
  return (Object.hasOwn(ALIASES, alias) ? ALIASES[alias] : undefined) ?? id;
}
