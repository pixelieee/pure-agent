// /btw <question>: a side question answered from the conversation so far, on the warm cache and without tools,
// while the main task goes on. Nothing is saved. A bare /btw shows the last answer again.
import { c } from "../common/terminal-text.js";
import type { SlashCommand } from "./types.js";

export const btw: SlashCommand = {
  name: "btw",
  args: "<question>",
  summary: "ask a side question without adding it to the conversation",
  whileBusy: true,
  open: (ui, arg) => ui.btw?.(arg) ?? false,
  async run({ session, out }, arg) {
    const question = arg.trim();
    const shown = question ? undefined : session.side.last;
    if (!question && !shown) return out.note("/btw <question>: ask about the conversation without adding to it", "muted");
    const { answer } = shown ?? { answer: await session.side.ask(question) };
    if (shown) out.print(c.gray(`btw · ${shown.question}`));
    if (answer.text.trim()) out.print(answer.text.trim());
    const tried = triedTools(answer.tools);
    if (tried) out.note(tried, "muted");
  },
};

/** The note for a side answer that tried to use tools, or "". */
export const triedTools = (tools: readonly string[]): string =>
  tools.length ? `tried to run ${[...new Set(tools)].join(", ")} · side questions can't run tools · ask in the main conversation` : "";
