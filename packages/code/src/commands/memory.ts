import { exact } from "@pure-agent/tui";
import { c, safe } from "../common/terminal-text.js";
import type { MemoryFile } from "../config/memory.js";
import type { MemoryChange } from "../config/memory-changes.js";
import type { Suggestion } from "../config/memory-suggestions.js";
import { tilde } from "../config/paths.js";
import type { CommandOutput, SlashCommand } from "./types.js";

const HOW = "/memory accept <n> [--global | --project] [other words] · /memory drop <n>";
const scope = (level: MemoryFile["level"]) => (level === "global" ? "all projects" : "this project");

/** What the user is told when the model has suggested something, in the place of the suggestion `instead` if that is given. */
export const suggested = (s: Suggestion, instead?: Suggestion): string =>
  `Remember for ${scope(s.level)}? "${exact(s.text).replaceAll('"', '\\"')}"${s.outside.length ? ` (after reading ${exact(s.outside.join(", "))})` : ""}${instead ? `, in the place of suggestion ${instead.id}: "${exact(instead.text).replaceAll('"', '\\"')}"` : ""} · /memory accept ${s.id} · /memory drop ${s.id}`;

const quoted = (line: string) => `"${exact(line.replace(/^- (?:\d{4}-\d\d-\d\d: )?/, "")).replaceAll('"', '\\"')}"`;

/** What the user is told when the model has changed memory by itself. */
export function kept({ added, removed }: MemoryChange): string {
  const where = scope((added ?? removed)!.level);
  if (!added) return `Forgotten for ${where}: ${quoted(removed!.line)} · /memory undo puts it back`;
  return `Remembered for ${where}: ${quoted(added.line)}${removed ? `, in the place of ${quoted(removed.line)}` : ""} · /memory undo takes it back`;
}

/** A line that was saved, with the way back. */
export function saved(out: CommandOutput, { level, line }: { level: MemoryFile["level"]; line: string }, off?: string): void {
  out.print(`remembered for ${scope(level)}: ${safe(line)}`, c.gray("/memory undo takes it out again"));
  if (off) out.print(c.yellow(`memory is off, so the model does not get it: ${off}`));
}

export const memory: SlashCommand = {
  name: "memory",
  args: "[accept <n> | drop <n> | undo]",
  summary: "what later conversations are told: the files, and what waits for your yes; undo takes the last change back",
  whileBusy: true,
  run({ out, memory }, arg) {
    const [, verb, id, level, text] = /^(accept|drop|undo)(?:\s+(\d{1,9}))?(?:\s+--(global|project)(?=\s|$))?(?:\s+([\s\S]+))?$/.exec(arg) ?? [];
    try {
      if (arg === "undo") {
        const { added, removed } = memory.undo();
        if (added) out.print(`taken out again: ${safe(added.line)}`);
        if (removed) out.print(`put back: ${safe(removed.line)}`);
        return;
      }
      if (verb === "accept" && id)
        return saved(out, memory.accept(Number(id), { level: level as MemoryFile["level"] | undefined, text }), memory.off);
      if (verb === "drop" && id && !level && !text) return out.print(`dropped: ${exact(memory.drop(Number(id)).text)}`);
    } catch (err) {
      return out.print(c.red(safe((err as Error).message)));
    }
    if (arg) return out.print(c.gray(`/memory shows the files and what waits · ${HOW} · /memory undo`));
    if (memory.off) out.print(c.yellow(`memory is off: ${memory.off}`));
    for (const f of memory.read()) {
      const size = f.bytes ? `${f.bytes.toLocaleString("en-US")} bytes` : "empty";
      out.print(`  ${c.bold(scope(f.level))} ${c.gray(`${size} ·`)} ${safe(tilde(f.path))}`);
      if (f.problem) out.print(c.yellow(`    it ${safe(f.problem)}`));
    }
    const problem = memory.suggestionsProblem();
    if (problem) out.print(c.yellow(`what the model suggested can't be shown: ${safe(problem)}`));
    const waiting = memory.suggestions();
    if (waiting.length) out.print(c.bold("suggested, not saved"));
    for (const s of waiting) {
      out.print(`  ${s.id}  ${exact(s.text)}`);
      const from = [scope(s.level), new Date(s.time).toLocaleDateString("sv"), ...(s.session ? [`session ${s.session}`] : [])];
      if (s.outside.length) from.push(`after reading ${s.outside.join(", ")}`);
      out.print(c.gray(`     ${exact(from.join(" · "))}`));
    }
    if (waiting.length) out.print(c.gray(HOW));
    out.print(c.gray("/remember <text> adds a line · edit the files in any editor, or make them; your next message goes by them"));
  },
};
