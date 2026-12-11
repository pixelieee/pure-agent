import type { SlashCommand } from "./types.js";

export const exit: SlashCommand = { name: "exit", summary: "quit", whileBusy: true, run: () => false };
export const quit: SlashCommand = { name: "quit", summary: "quit", whileBusy: true, run: () => false };
