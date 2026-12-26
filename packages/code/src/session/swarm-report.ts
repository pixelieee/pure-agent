// What the lead of a swarm is told when a worker's task ends: how it ended, what the user told the worker meanwhile, and
// the worker's last message.
import { quoted } from "../common/quoted.js";
import type { WorkerEnd, WorkerMessage } from "./worker.js";

/** Characters of a worker's last message, and of what the user wrote to it, that reach the lead. */
const MAX_REPORT = 32_000;

const cut = (s: string) => (s.length <= MAX_REPORT ? s : `[cut: the last ${MAX_REPORT} of ${s.length} characters]\n${s.slice(-MAX_REPORT)}`);

/** Whose messages a worker left unread, in the words for the lead. */
export function lastOf(unread: readonly WorkerMessage[]): string {
  const [user, lead] = [unread.some((m) => m.byUser), unread.some((m) => !m.byUser)];
  return [...(lead ? ["your last message"] : []), ...(user ? ["the user's last message to it"] : [])].join(" and ");
}

/**
 * The notice for the lead. `head` says how the task ended; `told` is what the user wrote to the worker, read or not;
 * `unread` are the messages that nobody will read.
 */
export function workerReport(name: string, head: string, end: WorkerEnd, told: readonly string[], unread: readonly WorkerMessage[]): string {
  const missed = unread.length ? ` It did not read ${lastOf(unread)}.` : "";
  const user = told.length
    ? `\nWhile it worked, the user told it (for the task as a whole, this counts as said to you):\n<report from="user">\n${quoted(cut(told.join("\n\n")))}\n</report>`
    : "";
  const said = end.text ? `${user ? "\n" : " "}Its last message:\n<report from="${name}">\n${quoted(cut(end.text))}\n</report>` : "";
  return head + missed + user + said;
}
