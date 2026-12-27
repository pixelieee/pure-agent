// A conversation's log as it is on disk: which calls in it have no result, and reading one that ends in the middle of a step.
import type { ToolUseBlock } from "@pure-agent/ai";
import { fromJSONL, type LogEvent } from "@pure-agent/core";

/** What the model is told of a call that was running, or waiting to run, when pure was killed. */
export const LOST_RESULT =
  "pure has no result of this call. The call may have run in full, in part or not at all: check what it did before you make it again.";

/** Where a log's last model turn is in it; -1 when it has none. */
export function lastTurn(log: readonly LogEvent[]): number {
  let at = log.length - 1;
  while (at >= 0 && log[at]!.type !== "model_response") at--;
  return at;
}

/** The name a tool call's result is logged under: for `tool_call`, the deferred tool it names unless cut off or invalid. */
function callName(call: ToolUseBlock, cut = false): string {
  if (cut || call.name !== "tool_call" || !call.input || typeof call.input !== "object" || Array.isArray(call.input)) return call.name;
  const { name, arguments: args } = call.input as { name?: unknown; arguments?: unknown };
  const validArgs = args === undefined || (typeof args === "object" && args !== null && !Array.isArray(args));
  return typeof name === "string" && validArgs ? name : call.name;
}

/** The open calls of the last model turn and the trailing call that ToolRunner treats as truncated, if any. */
function unresolved(log: readonly LogEvent[]): { open: ToolUseBlock[]; cutCall?: ToolUseBlock } {
  const at = lastTurn(log);
  const turn = log[at];
  // A refused response may hold a call that is never answered; the model does not see it again (see fold()).
  if (turn?.type !== "model_response" || turn.message.stop_reason === "refusal") return { open: [] };
  const calls = turn.message.content.filter((b): b is ToolUseBlock => b.type === "tool_use");
  const results = log.slice(at + 1).filter((e) => e.type === "tool_result");
  const cutOff = turn.message.stop_reason === "max_tokens" || turn.message.stop_reason === "model_context_window_exceeded";
  // When an output schema is active, loop.ts rejects structured_output ahead of ToolRunner and passes only the remaining calls.
  const structuredRejected =
    calls.length > 1 &&
    results.some(
      (r) => r.name === "structured_output" && r.isError && typeof r.output === "string" && r.output.startsWith("Call structured_output on its own"),
    );
  const cutCall = cutOff ? (structuredRejected ? calls.filter((c) => c.name !== "structured_output") : calls).at(-1) : undefined;
  // One result for each call (some models reuse an id in a turn): match by logged name first, then literal name, then id
  // alone so an earlier rejection for a later call does not consume an open call's slot.
  const matched = new Set<number>();
  const take = (match: (call: ToolUseBlock, result: { id: string; name: string }) => boolean) => {
    for (const [i, call] of calls.entries()) {
      if (matched.has(i)) continue;
      const found = results.findIndex((r) => match(call, r));
      if (found < 0) continue;
      results.splice(found, 1);
      matched.add(i);
    }
  };
  take((c, r) => r.id === c.id && r.name === callName(c, c === cutCall));
  take((c, r) => r.id === c.id && r.name === c.name);
  take((c, r) => r.id === c.id);
  return { open: calls.filter((_, i) => !matched.has(i)), cutCall };
}

/** The tool calls of a log's last model turn that have no result yet. Between tasks there are none. */
export function openCalls(log: readonly LogEvent[]): ToolUseBlock[] {
  return unresolved(log).open;
}

/**
 * The events of a saved log as they are, also while a call in it still runs. When the last line is cut (a write that did
 * not finish), that event is left out and `onCut` is called. Throws when anything else in it is not valid, or nothing
 * would be left.
 */
export function savedEvents(text: string, onCut?: () => void): LogEvent[] {
  let log: LogEvent[];
  try {
    log = fromJSONL(text);
  } catch (err) {
    if (text.endsWith("\n")) throw err;
    log = fromJSONL(text.slice(0, text.lastIndexOf("\n") + 1));
    if (!log.length) throw new Error("the log holds no whole line");
    onCut?.();
  }
  return log;
}

/** The events of a saved log to go on with: as savedEvents(), but a call without a result gets one that says so (LOST_RESULT). */
export function readLog(text: string, onCut?: () => void): LogEvent[] {
  const log = savedEvents(text, onCut);
  const { open, cutCall } = unresolved(log);
  for (const call of open) log.push({ type: "tool_result", id: call.id, name: callName(call, call === cutCall), output: LOST_RESULT, isError: true });
  return log;
}

/** For the user, when readLog() left something out of `what`. */
export const cutNotice = (what: string): string => `the end of ${what} is damaged; it continues without its last line`;
