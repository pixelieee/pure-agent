// Reminds the model to say what it does while it works: the `narrate` setting, on for a client of --rpc that shows the work
// folded away. A client may ask for that with --append-system-prompt; in a long conversation the model goes on as it did before
// all the same, often without a word.
import { isNotice } from "@pure-agent/ai";
import type { Hook, HookInput, HookResult, LogEvent } from "@pure-agent/core";
import { ASK_USER } from "./ask-user.js";

/** After so many responses without a word the model is reminded, and again after as many more. */
const SILENT = 4;

/** Whether the user has read a reply to this message already: it was answered beside the task (see side-questions.ts). */
const isAnswered = (e: LogEvent | undefined): boolean =>
  e?.type === "user" &&
  Array.isArray(e.content) &&
  e.content.some((b) => isNotice(b) && b.type === "text" && b.text.startsWith('<notice source="reply">'));

interface Silence {
  /** The place in the log of the user's last message, -1 for none. */
  at: number;
  /** How many of the last responses since then had calls and no text. */
  n: number;
  /** Whether the user has read something since then. */
  spoke: boolean;
}

/** A question to the user counts as a word, unless it was refused before they saw it. */
function silence(log: readonly LogEvent[]): Silence {
  let at = log.length - 1;
  while (at >= 0 && log[at]!.type !== "user") at--;
  const failed = new Set<string>();
  let n = 0;
  for (const e of log.slice(at + 1).reverse()) {
    if (e.type === "tool_result" && e.isError) failed.add(e.id);
    if (e.type !== "model_response") continue;
    const speaks = e.message.content.some((b) =>
      b.type === "tool_use" ? b.name === ASK_USER && !failed.has(b.id) : b.type === "text" && b.text.trim() !== "",
    );
    if (speaks) return { at, n, spoke: true };
    n++;
  }
  return { at, n, spoke: isAnswered(log[at]) };
}

/**
 * Hooks that ask for a sentence with each prompt, at once when the model begins without one all the same, and when it has worked
 * for long without another. A message that the user sends into a running task counts from its place in the conversation, and
 * is reminded of only afterwards. Sub-agents don't count. `log`: the conversation. `on`: asked each
 * time, as the user may turn it off while a task runs.
 */
export function speechReminder(log: () => readonly LogEvent[], on: () => boolean = () => true): Hook[] {
  let asked = 0;
  let last = -1;
  const count = ({ call, agent }: HookInput): HookResult => {
    if (!on() || !call || agent.includes("/")) return;
    const { at, n, spoke } = silence(log());
    if (at !== last || n < asked) asked = 0;
    last = at;
    const first = !spoke && n === 1 && !asked;
    if (!first && n < asked + SILENT) return;
    asked = n;
    return {
      context: first
        ? "You have not answered the user's message yet: they see that you work, not what you do. Unless your answer comes next, tell them now in a sentence or two what you understood and what you do first, in the same response as your next call."
        : `The user has read nothing from you for ${n} responses. Unless your answer comes next, tell them in your next response, together with its calls, in a sentence what you found or what you do now.`,
    };
  };
  const name = "speech";
  return [
    { name, event: "PostToolUse", run: count },
    { name, event: "PostToolUseFailure", run: count },
    {
      name,
      event: "UserPromptSubmit",
      run: ({ steer }): HookResult => {
        if (steer) return;
        asked = 0;
        if (!on()) return;
        return {
          context:
            "If this takes calls, answer first, before any call: a sentence or two to the user as text, saying what you understood and what you do first. Then make your calls in the same response. This holds whatever earlier responses in this conversation did: the user reads your text, not your thinking or your calls. Say in a sentence, too, what you found or decided whenever it changes what comes next, and before anything that takes long to write.",
        };
      },
    },
  ];
}
