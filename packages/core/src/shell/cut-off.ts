// Which background commands a saved conversation never told the end of, as pure was killed while they ran. It is read off the texts that the model got (see
// words.ts), as the log has nothing else about them.
import { outputText } from "../log.js";
import type { LogEvent } from "../types.js";
import { quoted } from "./words.js";

const ID = "sh-[0-9a-z]{4}";
/** The result of a call whose command went on without it. */
const WENT_ON = new RegExp(
  `^(?:Running in the background|Not ended after|The user moved it to the background|The user has written to you)[^\\n]*? as (${ID})[.,]`,
);
/** Where an end is told: a notice, or the answer of shell_output or shell_stop. */
const ENDED = new RegExp(`^(?:The background command )?(${ID}) (?:ended|was stopped)`);
const BEGINS =
  "These background commands were running when this conversation was last saved. How they ended is not known, and one may still be running:";

/** What to tell the model of such commands; undefined when there are none. `known`: those that this process has itself. */
export function cutOff(log: readonly LogEvent[], known: (id: string) => boolean): string | undefined {
  const calls = new Map<string, string>();
  const open = new Map<string, string>();
  for (const e of log) {
    if (e.type === "model_response") {
      for (const b of e.message.content) {
        if (b.type !== "tool_use" || b.name !== "shell") continue;
        const { command, description } = b.input as { command?: unknown; description?: unknown };
        calls.set(
          b.id,
          String(description || command)
            .replace(/\s+/g, " ")
            .slice(0, 200),
        );
      }
    } else if (e.type === "tool_result" && e.name === "shell") {
      const id = WENT_ON.exec(outputText(e.output))?.[1];
      if (id) open.set(id, calls.get(e.id) ?? "");
    } else if ((e.type === "notice" && e.source === "shell") || (e.type === "tool_result" && /^shell_(?:output|stop)$/.test(e.name))) {
      const text = e.type === "notice" ? e.content : outputText(e.output);
      if (text.startsWith(BEGINS)) for (const id of text.match(new RegExp(`(?<=^- )${ID}`, "gm")) ?? []) open.delete(id);
      // Only how the text begins: after that comes what the command printed.
      const ended = ENDED.exec(text)?.[1];
      if (ended) open.delete(ended);
    }
  }
  const lines = [...open].flatMap(([id, what]) => (known(id) ? [] : [`- ${id}${what ? `: ${quoted(what)}` : ""}`]));
  return lines.length ? `${BEGINS}\n${lines.join("\n")}` : undefined;
}
