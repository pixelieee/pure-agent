// What the lead of a swarm is told when a worker's task ends: how it ended, what the user told the worker meanwhile, and
// the worker's last message.
import { quoted } from "../common/quoted.js";
import type { WorkerEnd, WorkerMessage } from "./worker.js";

/** Characters of a worker's last message, and of what the user wrote to it, that reach the lead. */
const MAX_REPORT = 32_000;

const cut = (s: string) => (s.length <= MAX_REPORT ? s : `[cut: the last ${MAX_REPORT} of ${s.length} characters]\n${s.slice(-MAX_REPORT)}`);

/** What the user wrote to a worker. Its tag is not a report's: a worker may be named "user". */
const fromUser = (told: readonly string[]): string => `<user-message>\n${quoted(cut(told.join("\n\n")))}\n</user-message>`;

/** Whose messages a worker left unread, in the words for the lead. */
function lastOf(unread: readonly WorkerMessage[]): string {
  const [user, lead] = [unread.some((m) => m.byUser), unread.some((m) => !m.byUser)];
  return [...(lead ? ["your last message"] : []), ...(user ? ["the user's last message to it"] : [])].join(" and ");
}

/**
 * The notice for the lead. `head` says how the task ended; `told` is what the user wrote to the worker, but not what it
 * goes on with; `goOn`: the messages it left unread are its next task, else nobody reads them.
 */
export function workerReport(name: string, head: string, end: WorkerEnd, told: readonly string[], goOn: boolean): string {
  const rest = goOn ? ` It has not read ${lastOf(end.unread)} yet and goes on with that now: another report follows.` : "";
  const missed = end.unread.length && !goOn ? ` It did not read ${lastOf(end.unread)}.` : "";
  const user = told.length ? `\nWhile it worked, the user told it (for the task as a whole, this counts as said to you):\n${fromUser(told)}` : "";
  const said = end.text ? `${user ? "\n" : " "}Its last message:\n<report from="${name}">\n${quoted(cut(end.text))}\n</report>` : "";
  return head + rest + missed + user + said;
}

/** The notice for the lead when a worker can't go on with the messages it left unread; `told` are the user's among them. */
export function cantGoOn(name: string, unread: readonly WorkerMessage[], told: readonly string[], why: string): string {
  const user = told.length ? `\nThe user had told it (for the task as a whole, this counts as said to you):\n${fromUser(told)}` : "";
  return `Worker ${name} could not go on with ${lastOf(unread)}: ${why}${user}`;
}
