import type { CommandContext, SlashCommand } from "./types.js";

const clearConversation = ({ session, out }: CommandContext) => {
  session.reset();
  out.note("conversation cleared");
};

export const reset: SlashCommand = { name: "reset", summary: "clear the conversation", run: clearConversation };
export const clear: SlashCommand = { name: "clear", summary: "clear the conversation (same as /reset)", run: clearConversation };
