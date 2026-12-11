import type { SlashCommand } from "./types.js";

export const exit: SlashCommand = { name: "exit", aliases: ["quit"], summary: "quit", whileBusy: true, run: () => false };
