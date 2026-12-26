// What the lead of a swarm is told when a worker's task ends: how it ended, which files a task that did not finish had
// changed, what the user told the worker meanwhile, and the worker's last message.
import type { Envelope } from "@pure-agent/core";
import { quoted } from "../common/quoted.js";
import type { WorkerEnd, WorkerMessage } from "./worker.js";

/** Characters of a worker's last message, and of what the user wrote to it, that reach the lead. */
const MAX_REPORT = 32_000;

/** File names of an unfinished task that reach the lead. */
const MAX_FILES = 50;

const cut = (s: string) => (s.length <= MAX_REPORT ? s : `[cut: the last ${MAX_REPORT} of ${s.length} characters]\n${s.slice(-MAX_REPORT)}`);

/** Whose messages a worker left unread, in the words for the lead. */
export function lastOf(unread: readonly WorkerMessage[]): string {
  const [user, lead] = [unread.some((m) => m.byUser), unread.some((m) => !m.byUser)];
  return [...(lead ? ["your last message"] : []), ...(user ? ["the user's last message to it"] : [])].join(" and ");
}

/** The files that the `write` and `edit` calls of a task changed, as its events tell. */
export class ChangedFiles {
  private readonly files = new Set<string>();
  /** Calls whose result is not in yet, with their file. */
  private readonly calls = new Map<string, string>();

  see(e: Envelope["event"]): void {
    if (e.type === "tool_call" && (e.name === "write" || e.name === "edit")) {
      const file = (e.input as { path?: unknown } | null)?.path;
      if (typeof file === "string") this.calls.set(e.id, file);
    } else if (e.type === "tool_result") {
      const file = this.calls.get(e.id);
      this.calls.delete(e.id);
      if (file !== undefined && !e.isError) this.files.add(file);
    }
  }

  /** In the words for the lead. */
  toString(): string {
    const all = [...this.files];
    const more = all.length > MAX_FILES ? ` and ${all.length - MAX_FILES} more` : "";
    const names = all.length ? quoted(all.slice(0, MAX_FILES).join(", ")) + more : "no file";
    return `With write and edit it had changed ${names}; a command may have changed others.`;
  }
}

/** A worker's last message as the lead gets it. */
export const lastMessage = (name: string, text: string): string => `Its last message:\n<report from="${name}">\n${quoted(cut(text))}\n</report>`;

/**
 * The notice for the lead. `head` says how the task ended; `told` is what the user wrote to the worker, read or not;
 * `unread` are the messages that nobody will read.
 */
export function workerReport(
  name: string,
  head: string,
  end: Pick<WorkerEnd, "stop" | "text">,
  changed: ChangedFiles,
  told: readonly string[],
  unread: readonly WorkerMessage[],
): string {
  const files = end.stop === "end_turn" ? "" : ` ${changed}`; // one that finished says itself what it did
  const missed = unread.length ? ` It did not read ${lastOf(unread)}.` : "";
  const user = told.length
    ? `\nWhile it worked, the user told it (for the task as a whole, this counts as said to you):\n<report from="user">\n${quoted(cut(told.join("\n\n")))}\n</report>`
    : "";
  const said = end.text ? `${user ? "\n" : " "}${lastMessage(name, end.text)}` : "";
  return head + files + missed + user + said;
}
