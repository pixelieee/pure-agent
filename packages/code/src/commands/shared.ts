// What several commands use: saving a choice as the default, switching model, describing approvals.
import { exact } from "@pure-agent/tui";
import { pureHome } from "../config/paths.js";
import { saveUserConfig, userConfigFile, type PureConfig } from "../config/settings.js";
import type { ModeContext } from "../modes/context.js";
import { c } from "../common/terminal-text.js";
import type { HookSet } from "../config/hooks.js";
import type { McpSet } from "../config/mcp.js";
import type { CommandOutput } from "./types.js";

export const COMPAT_NOTE = "compatible mode: no thinking, effort or caching";

/** Which calls run without asking, in words. */
export const approvals = (ctx: Pick<ModeContext, "allowed">): string => {
  const auto = [...ctx.allowed].filter((p) => p !== "read");
  return auto.length ? `auto-approving ${auto.join(", ")}` : "writes and commands ask first";
};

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

/**
 * What a hook or a server runs with, a line for each field and none of it cut and every character in
 * sight. Without colour: the TUI wraps such lines, and cuts coloured ones at its edge. Text with a line break or a tab, and a
 * list, are shown as JSON.
 */
export function details(out: CommandOutput, fields: object): void {
  for (const [name, v] of Object.entries(fields))
    if (v !== undefined) out.print(`    ${exact(`${name}: ${typeof v === "string" && !/[\r\n\t]/.test(v) ? v : JSON.stringify(v)}`)}`);
}

/**
 * Approve these waiting `ids` of the project's, if the last list showed each as it is now; if not, `list` them and approve
 * none. Returns whether they are approved; a note says why not.
 */
export function approveShown(out: CommandOutput, set: HookSet | McpSet, ids: string[], command: string, list: () => void): boolean {
  if (!ids.every((id) => set.shown.includes(id))) {
    out.note(`nothing is approved yet: read the list, then ${command} approve approves what waits in it`);
    list();
    return false;
  }
  try {
    set.approve(ids);
    return true;
  } catch (err) {
    out.note((err as Error).message, "warning");
    return false;
  }
}

/** A row of /status and friends: a grey label, then the value. */
export const row = (out: CommandOutput, label: string, value: string) => out.print(`${c.gray(label.padEnd(12))}${value}`);
