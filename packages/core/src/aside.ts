// The messages of a side question (Agent.aside): the conversation so far, made whole, and the question.
import { apply } from "./log.js";
import type { Content, Message } from "./types.js";

/** The result an aside() gives a call of the main run that has none yet. */
const ASIDE_PENDING = "No result yet: this call is still running or waiting for approval in the main conversation.";

/** A copy of the conversation with `content` as a new user message; calls still without a result get a placeholder one. */
export function asideMessages(history: readonly Message[], content: Content): Message[] {
  const messages = structuredClone(history) as Message[];
  let i = messages.length - 1;
  while (i >= 0 && messages[i]!.role !== "assistant") i--;
  const turn = messages[i];
  if (turn && Array.isArray(turn.content)) {
    const done = new Set(
      messages
        .slice(i + 1)
        .flatMap((m) => (Array.isArray(m.content) ? m.content.flatMap((b) => (b.type === "tool_result" ? [b.tool_use_id] : [])) : [])),
    );
    for (const b of turn.content)
      if (b.type === "tool_use" && !done.has(b.id))
        apply(messages, { type: "tool_result", id: b.id, name: b.name, output: ASIDE_PENDING, isError: false });
  }
  messages.push({ role: "user", content });
  return messages;
}
