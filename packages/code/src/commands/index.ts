// The slash command registry: one object per command, used by every mode. Adding a command is adding a file
// and a line here. The order is the order of /help and the menu.
import type { ModeContext } from "../modes/context.js";
import { effort } from "./effort.js";
import { exit, quit } from "./exit.js";
import { help } from "./help.js";
import { model } from "./model.js";
import { rename } from "./rename.js";
import { clear, reset } from "./reset.js";
import { resume } from "./resume.js";
import { status } from "./status.js";
import { thinking } from "./thinking.js";
import { tools } from "./tools.js";
import type { CommandOutput, SlashCommand } from "./types.js";

export type { CommandContext, CommandOutput, CommandUI, SlashCommand } from "./types.js";

export const COMMANDS: readonly SlashCommand[] = [help, model, effort, thinking, tools, status, resume, rename, reset, clear, exit, quit];

export const findCommand = (name: string): SlashCommand | undefined => COMMANDS.find((c) => c.name === name);

/** Run a slash command by name with this output. Returns false to quit. */
export async function runCommand(ctx: ModeContext, out: CommandOutput, name: string, arg: string): Promise<boolean> {
  const command = findCommand(name);
  if (!command) return true;
  return (await command.run({ ...ctx, out, commands: COMMANDS }, arg)) !== false;
}
