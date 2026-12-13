// /compact [focus]: summarize the conversation and go on from the summary, with the user's messages quoted and
// the recent part kept as it was. The core does the work (Agent.compact); this names what happened.
import type { SlashCommand } from "./types.js";

/** A token count for a line: 1,234 → "1.2k", 45,678 → "46k". */
const kilo = (n: number): string => (n < 1000 ? String(n) : n < 10_000 ? `${(n / 1000).toFixed(1)}k` : `${Math.round(n / 1000)}k`);

export const compact: SlashCommand = {
  name: "compact",
  args: "[focus]",
  summary: "summarize the conversation to free context; text after it says what to keep",
  async run({ session, out }, arg) {
    out.note("compacting the conversation…");
    const rec = await session.compact(arg);
    if (rec.ok) out.note(`compacted · ${kilo(rec.tokensBefore)} → ${kilo(rec.tokensAfter)} tokens`);
  },
};
