import type { SlashCommand } from "./types.js";

export const newSession: SlashCommand = {
  name: "new",
  aliases: ["clear"],
  summary: "start a new conversation (this one stays in /resume)",
  async run({ session, out }) {
    await session.reset();
    out.note("new conversation · the last one is in /resume");
  },
};
