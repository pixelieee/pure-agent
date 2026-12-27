// The permission modes: what each does with a write or a command that --allow doesn't cover, and what the model is told
// in plan mode. The TUI (Shift+Tab) and --rpc (`set`) both decide by this.
import type { Content, Permission } from "@pure-agent/core";
import { MODES, type Mode } from "@pure-agent/tui";
import { PLAN_NOTE, PLAN_NOTE_READS } from "../common/blocks.js";

/** The modes that --rpc offers: yolo takes the --yolo flag. */
export const SAFE_MODES = MODES.filter((m) => m !== "yolo");

const PLAN_DENIAL = "plan mode: propose the change instead";
const PLAN_COMMANDS =
  " (the only commands that run are those known to just read files in the working directory, such as ls, cat, grep, rg and find, also chained or piped)";

/**
 * What a mode does with a call: true runs it, "ask" asks the user, `deny` refuses it with a reason for the model. A call
 * that a hook asks about (`hookAsk`; a protected path is one) never runs unasked. `asksInPlan`: the user lets this tool ask
 * where plan mode would refuse it. `onlyReads`: whether it is a command that surely only reads files, which plan mode runs
 * too; undefined when it runs no command, or this is none.
 */
export function decide(
  mode: Mode,
  permission: Permission,
  hookAsk?: string,
  { asksInPlan = false, onlyReads }: { asksInPlan?: boolean; onlyReads?: boolean } = {},
): true | "ask" | { deny: string } {
  if (permission === "read" && !hookAsk) return true;
  if (mode === "plan") {
    if (onlyReads && !hookAsk) return true;
    return asksInPlan ? "ask" : { deny: PLAN_DENIAL + (onlyReads === false ? PLAN_COMMANDS : "") };
  }
  if (hookAsk) return "ask";
  return mode === "auto" || mode === "yolo" || (mode === "accept-edits" && permission === "write") ? true : "ask";
}

/** A task as the model gets it: in plan mode, with a note that says so. `readsRun`: plan mode runs the commands that only read. */
export const taskIn = (mode: Mode, content: Content, readsRun: boolean): Content =>
  mode === "plan"
    ? [
        ...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content),
        { type: "text", text: readsRun ? PLAN_NOTE_READS : PLAN_NOTE },
      ]
    : content;
