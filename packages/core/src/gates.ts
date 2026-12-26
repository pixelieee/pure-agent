// Permission gates: whether a write/exec call may run. The agent's gates and those of the agents above it are asked in
// turn, outermost first; "ask" puts the question to the client as an approval_request.
import type { ToolUseBlock } from "@pure-agent/ai";
import type { Runtime } from "./runtime.js";
import type { CanUseTool, Tool } from "./types.js";

/** Who decides a call: AgentOptions.canUseTool. */
export type Gate = CanUseTool | "ask";

/**
 * Decide whether a write/exec call may run. null = no gate configured (allowed, not logged).
 * Every gate must allow it: one refusal refuses it, and if any gate says "ask", it is asked once.
 */
export async function authorize(
  gates: readonly Gate[],
  call: ToolUseBlock,
  tool: Tool,
  rt: Pick<Runtime, "signal" | "ids" | "emit" | "approvals">,
  hookAsk?: string,
): Promise<{ allow: boolean; reason?: string } | null> {
  if (!gates.length) return hookAsk ? { allow: false, reason: `A hook asked for approval (${hookAsk}), and nothing here can give it.` } : null;
  const cancelled = { allow: false, reason: "Cancelled: the user interrupted." };
  let ask = false;
  for (const gate of gates) {
    if (rt.signal.aborted) return cancelled;
    let answer: boolean | "ask" | { deny: string };
    try {
      const c = { id: rt.ids.of(call.id), name: call.name, input: call.input };
      answer = gate === "ask" ? "ask" : await gate(c, tool, rt.signal, hookAsk ? { ask: hookAsk } : undefined);
    } catch {
      return rt.signal.aborted ? cancelled : { allow: false, reason: "Approval check failed." };
    }
    if (rt.signal.aborted) return cancelled;
    if (answer === "ask") ask = true;
    else if (typeof answer === "object") return { allow: false, reason: answer.deny };
    else if (answer !== true) return { allow: false };
  }
  if (!ask) return { allow: true };
  rt.emit({
    type: "approval_request",
    id: call.id,
    name: call.name,
    input: call.input,
    permission: tool.permission,
    ...(hookAsk ? { reason: hookAsk } : {}),
  });
  return new Promise((resolve) => {
    const onAbort = () => resolve(cancelled);
    rt.signal.addEventListener("abort", onAbort, { once: true });
    rt.approvals.set(rt.ids.of(call.id), (d) => {
      rt.signal.removeEventListener("abort", onAbort);
      rt.approvals.delete(rt.ids.of(call.id));
      resolve(d);
    });
  });
}
