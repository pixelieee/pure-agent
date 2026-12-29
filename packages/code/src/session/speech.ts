// Reminds the model to talk with the user while it works, for a client of --rpc that shows the work folded away. What the
// system prompt says of it holds in a new conversation; in a long one the model goes on as it did before, often without a word.
import type { Hook, HookInput, HookResult, LogEvent } from "@pure-agent/core";

/** After so many responses without a word the model is reminded, and again after as many more. */
const SILENT = 4;

/** How many of the last responses had calls and no text, since the user's last message, and whether one before them had. */
function silence(log: readonly LogEvent[]): { n: number; spoke: boolean } {
  let n = 0;
  for (let i = log.length - 1; i >= 0; i--) {
    const e = log[i]!;
    if (e.type === "user") break;
    if (e.type !== "model_response") continue;
    if (e.message.content.some((b) => b.type === "text" && b.text.trim())) return { n, spoke: true };
    n++;
  }
  return { n, spoke: false };
}

/**
 * Hooks that ask for a sentence with each message of the user, at once when the model begins without one all the same, and when
 * it has worked for long without another. Sub-agents don't count. `log`: the conversation.
 */
export function speechReminder(log: () => readonly LogEvent[]): Hook[] {
  let asked = 0;
  const count = ({ call, agent }: HookInput): HookResult => {
    if (!call || agent.includes("/")) return;
    const { n, spoke } = silence(log());
    if (n < asked) asked = 0;
    const first = !spoke && n === 1 && !asked;
    if (!first && n < asked + SILENT) return;
    asked = n;
    return {
      context: first
        ? "You have not answered the user's message yet: they see that you work, not what you do. Unless your answer comes next, tell them now in a sentence or two what you understood and what you do first, in the same response as your next call."
        : `The user has read nothing from you for ${n} responses. In your next response, together with its calls, tell them in a sentence what you found or what you do now.`,
    };
  };
  const name = "speech";
  return [
    { name, event: "PostToolUse", run: count },
    { name, event: "PostToolUseFailure", run: count },
    {
      name,
      event: "UserPromptSubmit",
      run: () => {
        asked = 0;
        return {
          context:
            "If this takes calls, answer first, before any call: a sentence or two to the user as text, saying what you understood and what you do first. Then make your calls in the same response. This holds whatever earlier responses in this conversation did: the user reads your text, not your thinking or your calls.",
        };
      },
    },
  ];
}
