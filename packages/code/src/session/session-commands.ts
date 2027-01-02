// The background commands of a session: where their output goes, and their tools in the place of the plain shell.
import path from "node:path";
import { BackgroundCommands, shell, type CommandInfo, type Tool } from "@pure-agent/core";
import { commandOutput } from "./command-output.js";

/** The background commands of the conversations that `id()` names, one after the other. `onChange`: see BackgroundCommandsOptions. */
export const sessionCommands = (home: string, id: () => string | null, onChange: (command: CommandInfo) => void): BackgroundCommands =>
  new BackgroundCommands({ dir: commandOutput(path.join(home, "command-output"), id), onChange });

/** `tools` with those of `commands` in the place of core's `shell`. */
export const withCommands = (tools: readonly Tool[], commands: BackgroundCommands | undefined): Tool[] =>
  tools.flatMap((t) => (commands && t === shell ? commands.tools : [t]));
