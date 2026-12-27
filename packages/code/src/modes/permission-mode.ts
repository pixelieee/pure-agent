// The permission modes: what each does with a write or a command that --allow doesn't cover, and what the model is told
// in plan mode. The TUI (Shift+Tab) and --rpc (`set`) both decide by this.
import type { Content, Permission } from "@pure-agent/core";
import { MODES, type Mode } from "@pure-agent/tui";
import { PLAN_NOTE } from "../common/blocks.js";

/** The modes that --rpc offers: yolo takes the --yolo flag. */
export const SAFE_MODES = MODES.filter((m) => m !== "yolo");

const PLAN_DENIAL = "plan mode: propose the change instead";

/**
 * What a mode does with a call: true runs it, "ask" asks the user, `deny` refuses it with a reason for the model. A call
 * that a hook asks about (`hookAsk`; a protected path is one) never runs unasked. `asksInPlan`: the user lets this tool ask
 * where plan mode would refuse it.
 */
export function decide(mode: Mode, permission: Permission, hookAsk?: string, asksInPlan = false): true | "ask" | { deny: string } {
  if (permission === "read" && !hookAsk) return true;
  if (mode === "plan") return asksInPlan ? "ask" : { deny: PLAN_DENIAL };
  if (hookAsk) return "ask";
  return mode === "auto" || mode === "yolo" || (mode === "accept-edits" && permission === "write") ? true : "ask";
}

/** A task as the model gets it: in plan mode, with a note that says so. */
export const taskIn = (mode: Mode, content: Content): Content =>
  mode === "plan"
    ? [...(typeof content === "string" ? [{ type: "text" as const, text: content }] : content), { type: "text", text: PLAN_NOTE }]
    : content;
