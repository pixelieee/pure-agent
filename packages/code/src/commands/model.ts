import { providerNames } from "@pure-agent/ai";
import { modelLines } from "../config/providers.js";
import { describeError } from "../modes/errors.js";
import { c, safe } from "../common/terminal-text.js";
import { remember, row, switchModel } from "./shared.js";
import type { CommandContext, SlashCommand } from "./types.js";

/** /model with no id: the models the provider lists, grouped by family, with context window and efforts. */
async function listModels(ctx: CommandContext): Promise<void> {
  const { session, out } = ctx;
  try {
    const models = await session.agent.provider.listModels?.(AbortSignal.timeout(30_000));
    if (!models?.length) return void out.print(c.gray(`${session.providerName} lists no models; /model <id> switches`));
    for (const line of modelLines(models, session.model)) out.print(/^[ *]/.test(line) ? line : c.bold(line));
    out.print(c.gray(`/model <id> switches; /model <provider>/<id> switches provider too (${providerNames(session.providers).join(", ")})`));
  } catch (err) {
    out.print(c.red(`cannot list models: ${safe(describeError(ctx, err))}`));
  }
}

export const model: SlashCommand = {
  name: "model",
  args: "[id]",
  summary: "list the models, or switch: <id> or <provider>/<id>",
  open: (ui, arg) => !arg && !!ui.pickModel && (ui.pickModel(), true),
  async run(ctx, arg) {
    const { session, out } = ctx;
    if (!arg) await listModels(ctx);
    else if (/\s/.test(arg)) {
      out.print(c.red("a model id has no spaces"));
      out.rejected?.();
    } else if (switchModel(ctx, out, arg)) {
      if (!session.hasTemporaryProvider) remember(out, { provider: session.providerName, model: session.model });
    } else out.rejected?.();
    row(out, "model", session.label + (arg ? c.gray(" (from the next task)") : ""));
  },
};
