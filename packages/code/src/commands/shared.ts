// What several commands use: saving a choice as the default, switching model, describing approvals.
import os from "node:os";
import path from "node:path";
import { pureHome } from "../config/paths.js";
import { saveUserConfig, userConfigFile, type PureConfig } from "../config/settings.js";
import type { ModeContext } from "../modes/context.js";
import { c } from "../common/terminal-text.js";
import type { CommandOutput } from "./types.js";

export const COMPAT_NOTE = "compatible mode: no thinking, effort or caching";

/** Which calls run without asking, in words. */
export const approvals = (ctx: Pick<ModeContext, "allowed">): string => {
  const auto = [...ctx.allowed].filter((p) => p !== "read");
  return auto.length ? `auto-approving ${auto.join(", ")}` : "writes and commands ask first";
};

/** The home directory as `~`, a path under it as `~/…`. */
export const tilde = (p: string) => (p === os.homedir() || p.startsWith(os.homedir() + path.sep) ? "~" + p.slice(os.homedir().length) : p);

/** A model or effort chosen in the session becomes the default in the user's config file. */
export function remember(
  out: CommandOutput,
  patch: Pick<PureConfig, "provider" | "model" | "effort" | "thinking" | "toolOutput" | "theme" | "scheme">,
): void {
  try {
    saveUserConfig(pureHome(), patch);
  } catch (err) {
    out.print(c.yellow(`cannot save ${userConfigFile(pureHome())}: ${(err as Error).message}`));
  }
}

/** /model <id> or <provider>/<id>: the same conversation, from the next task. False (and said why) when it failed. */
export function switchModel(ctx: Pick<ModeContext, "session">, out: CommandOutput, arg: string, fresh = false): boolean {
  try {
    ctx.session.switchModel(arg, fresh);
    return true;
  } catch (err) {
    out.print(c.red((err as Error).message));
    return false;
  }
}

/** A row of /status and friends: a grey label, then the value. */
export const row = (out: CommandOutput, label: string, value: string) => out.print(`${c.gray(label.padEnd(12))}${value}`);
