// The shape of a slash command, and what it runs with.
import type { ModeContext } from "../modes/context.js";

/** Where a command's output goes: lines (a string may hold several), and short notes. */
export interface CommandOutput {
  print(...lines: string[]): void;
  note(text: string, tone?: "muted" | "warning"): void;
  /** Stop a follow-up command when the requested change was rejected. */
  rejected?(): void;
}

/**
 * What an interactive front end can do in a command's place: open a picker, toggle a view. A front end that
 * can't leaves these out, and the command prints instead.
 */
export interface CommandUI {
  help?(): void;
  pickSession?(): void;
  pickModel?(): void;
  pickEffort?(): void;
  view?(arg: string): void;
  provider?(): void;
  /** Show a side question's answer in a panel (/btw). */
  btw?(arg: string): boolean;
  /** Start a task in swarm mode (/swarm). */
  swarm?(task: string): boolean;
}

export interface CommandContext extends ModeContext {
  out: CommandOutput;
  /** The registry, for /help. */
  commands: readonly SlashCommand[];
}

export interface SlashCommand {
  name: string;
  /** Other names it answers to (/quit for /exit), shown only when typed. */
  aliases?: string[];
  /** Argument synopsis, e.g. `[id]`. */
  args?: string;
  /** One line for /help and the menu. */
  summary: string;
  /** May run while a task does (it doesn't change the agent). */
  whileBusy?: boolean;
  /** Let an interactive front end handle it (see CommandUI). True when it did. */
  open?(ui: CommandUI, arg: string): boolean;
  /** Run it. Return false (or a promise of false) to quit; anything else carries on. */
  run(ctx: CommandContext, arg: string): unknown;
}
