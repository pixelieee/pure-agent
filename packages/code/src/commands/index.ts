// The slash command registry: one object per command, used by every mode. Adding a command is adding a file
// and a line here. The order is the order of /help and the menu.
import type { ModeContext } from "../modes/context.js";
import { btw } from "./btw.js";
import { compact } from "./compact.js";
import { effort } from "./effort.js";
import { exit } from "./exit.js";
import { help } from "./help.js";
import { hooks } from "./hooks.js";
import { mcp } from "./mcp.js";
import { memory } from "./memory.js";
import { model } from "./model.js";
import { narrate } from "./narrate.js";
import { remember } from "./remember.js";
import { rename } from "./rename.js";
import { shells } from "./shells.js";
import { skills } from "./skills.js";
import { newSession } from "./new.js";
import { provider } from "./provider.js";
import { resume } from "./resume.js";
import { review } from "./review.js";
import { status } from "./status.js";
import { swarm } from "./swarm.js";
import { tools } from "./tools.js";
import type { CommandOutput, SlashCommand } from "./types.js";
import { view } from "./view.js";

export type { CommandContext, CommandOutput, CommandUI, SlashCommand } from "./types.js";

export const COMMANDS: readonly SlashCommand[] = [
  help,
  model,
  effort,
  provider,
  view,
  narrate,
  status,
  tools,
  shells,
  skills,
  memory,
  remember,
  mcp,
  hooks,
  review,
  swarm,
  compact,
  btw,
  newSession,
  resume,
  rename,
  exit,
];

/** A command by name or alias. */
export const findCommand = (name: string): SlashCommand | undefined => COMMANDS.find((c) => c.name === name || c.aliases?.includes(name));

/** Run a slash command by name with this output. Returns false to quit. */
export async function runCommand(ctx: ModeContext, out: CommandOutput, name: string, arg: string): Promise<boolean> {
  const command = findCommand(name);
  if (!command) return true;
  return (await command.run({ ...ctx, out, commands: COMMANDS }, arg)) !== false;
}
