// A conversation's log as it is on disk: where one can be saved, and reading one whose end is damaged.
import { fromJSONL, type LogEvent } from "@pure-agent/core";

/**
 * How many of the log's events, from the start, make a conversation that can go on: up to the last point where every
 * tool call has its result. The whole log between tasks; less while calls run.
 */
export function settled(log: readonly LogEvent[]): number {
  let open = 0;
  let end = 0;
  for (const [i, e] of log.entries()) {
    // A refused response may hold a call that is never answered; the model does not see it again (see fold()).
    if (e.type === "model_response") open = e.message.stop_reason === "refusal" ? 0 : e.message.content.filter((b) => b.type === "tool_use").length;
    else if (e.type === "tool_result") open--;
    if (open <= 0) end = i + 1;
  }
  return end;
}

/**
 * The events of a saved log. When its end is missing (a write that did not finish), the step that was cut is left out,
 * and `onCut` is called. Throws when anything else in it is not valid, or nothing would be left.
 */
export function readLog(text: string, onCut?: () => void): LogEvent[] {
  let whole: LogEvent[];
  let torn = false;
  try {
    whole = fromJSONL(text);
  } catch (err) {
    if (text.endsWith("\n")) throw err;
    whole = fromJSONL(text.slice(0, text.lastIndexOf("\n") + 1));
    torn = true;
  }
  const log = whole.slice(0, settled(whole));
  if (!torn && log.length === whole.length) return log;
  if (!log.length) throw new Error("the log holds no complete step");
  onCut?.();
  return log;
}

/** For the user, when readLog() left something out of `what`. */
export const cutNotice = (what: string): string => `the end of ${what} is damaged; it continues from the last complete step before that`;
