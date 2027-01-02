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

/** The tool calls of a log's last model turn that have no result yet. Between tasks there are none. */
export function openCalls(log: readonly LogEvent[]): ToolUseBlock[] {
  const at = lastTurn(log);
  const turn = log[at];
  // A refused response may hold a call that is never answered; the model does not see it again (see fold()).
  if (turn?.type !== "model_response" || turn.message.stop_reason === "refusal") return [];
  const ids = log.slice(at).flatMap((e) => (e.type === "tool_result" ? [e.id] : []));
  // One result for each call: some models use an id twice in a turn.
  return turn.message.content.filter((b) => b.type === "tool_use").filter((b) => !(ids.includes(b.id) && ids.splice(ids.indexOf(b.id), 1)));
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

/** The name under which a call's result is logged: a deferred tool runs through `tool_call`, and has its own. */
function loggedName({ name, input }: ToolUseBlock): string {
  const deferred = name === "tool_call" ? (input as { name?: unknown } | null)?.name : undefined;
  return typeof deferred === "string" ? deferred : name;
}

/** The events of a saved log to go on with: as savedEvents(), but a call without a result gets one that says so (LOST_RESULT). */
export function readLog(text: string, onCut?: () => void): LogEvent[] {
  const log = savedEvents(text, onCut);
  for (const call of openCalls(log)) log.push({ type: "tool_result", id: call.id, name: loggedName(call), output: LOST_RESULT, isError: true });
  return log;
}

/** For the user, when readLog() left something out of `what`. */
export const cutNotice = (what: string): string => `the end of ${what} is damaged; it continues without its last line`;
