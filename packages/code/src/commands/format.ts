// The command list as text, for /help and --help.
import type { SlashCommand } from "./types.js";

/** One line per command: `/name args`, then its summary. */
export const formatHelp = (commands: readonly SlashCommand[], indent = "  "): string =>
  commands.map((c) => `${indent}${`/${c.name}${c.args ? " " + c.args : ""}`.padEnd(18)} ${c.summary}`).join("\n");
