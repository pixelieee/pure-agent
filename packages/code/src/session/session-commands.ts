// The background commands of a session: where their output goes, and their tools in the place of the plain shell.
import path from "node:path";
import { BackgroundCommands, shell, type CommandInfo, type Tool } from "@pure-agent/core";
import { commandOutput, outputFolder } from "./command-output.js";

/** The background commands of the conversations that `session()` has, one after the other. `onChange`: see BackgroundCommandsOptions. */
export const sessionCommands = (
  home: string,
  session: () => { id: string | null; file?: string },
  onChange: (command: CommandInfo) => void,
): BackgroundCommands => new BackgroundCommands({ dir: commandOutput(path.join(home, "command-output"), () => outputFolder(session())), onChange });

/** `tools` with those of `commands` in the place of core's `shell`. */
export const withCommands = (tools: readonly Tool[], commands: BackgroundCommands | undefined): Tool[] =>
  tools.flatMap((t) => (commands && t === shell ? commands.tools : [t]));
