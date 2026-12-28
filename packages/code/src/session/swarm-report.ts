// What the lead of a swarm is told when a worker's task ends: how it ended, which files a task that did not finish had
// changed, what the user told the worker meanwhile, and the worker's last message.
import type { Envelope } from "@pure-agent/core";
import path from "node:path";
import { quoted, quotedString } from "../common/quoted.js";
import type { WorkerEnd, WorkerMessage } from "./worker.js";

/** Characters of a worker's last message, and of what the user wrote to it, that reach the lead. */
const MAX_REPORT = 32_000;

/** File names of an unfinished task that reach the lead. */
const MAX_FILES = 50;
/** Characters of each. */
const MAX_NAME = 200;
/** Characters of a failed worker's error that reach the lead. */
const MAX_ERROR = 2_000;

const cut = (s: string, max = MAX_REPORT) => (s.length <= max ? s : `[cut: the last ${max} of ${s.length} characters]\n${s.slice(-max)}`);

/** What the user wrote to a worker. Its tag is not a report's: a worker may be named "user". */
export const fromUser = (told: readonly string[]): string => `<user-message>\n${quoted(cut(told.join("\n\n")))}\n</user-message>`;

/** Whose messages a worker left unread, in the words for the lead. */
function lastOf(unread: readonly WorkerMessage[]): string {
  const [user, lead] = [unread.some((m) => m.byUser), unread.some((m) => !m.byUser)];
  return [...(lead ? ["your last message"] : []), ...(user ? ["the user's last message to it"] : [])].join(" and ");
}

/** The files that the `write` and `edit` calls of a task changed, as its events tell. */
export class ChangedFiles {
  /** By full path, as the worker wrote it first: one file can be `a.txt`, `./a.txt` and an absolute path. */
  private readonly files = new Map<string, string>();
  /** Calls whose result is not in yet. One that waits for the user's answer has changed nothing. */
  private readonly calls = new Map<string, { name: string; file: string; waits?: boolean }>();

  /** `cwd`: the worker's directory. */
  constructor(private readonly cwd = process.cwd()) {}

  see(e: Envelope["event"]): void {
    if (e.type === "tool_call" && (e.name === "write" || e.name === "edit")) {
      const file = (e.input as { path?: unknown } | null)?.path;
      if (typeof file === "string") this.calls.set(e.id, { name: e.name, file });
    } else if (e.type === "approval_request" || e.type === "approval") {
      const call = this.calls.get(e.id);
      if (call) call.waits = e.type === "approval_request" || !e.allow;
    } else if (e.type === "tool_result") {
      const call = this.calls.get(e.id);
      this.calls.delete(e.id);
      if (call && !e.isError) this.add(call.file);
    }
  }

  private add(file: string): void {
    const full = path.resolve(this.cwd, file);
    const key = process.platform === "win32" ? full.toLowerCase() : full;
    if (!this.files.has(key)) this.files.set(key, file);
  }

  /** In the words for the lead. */
  toString(): string {
    const running = [...this.calls.values()].filter((c) => !c.waits);
    const calls = running.map((c) => `${c.name === "edit" ? "an edit" : "a write"} of ${quotedString(c.file, MAX_NAME)}`);
    const open = calls.length ? `; still running then: ${listed(calls)}` : "";
    const names = listed([...this.files.values()].map((f) => quotedString(f, MAX_NAME))) || "no file";
    return `With write and edit it had changed ${names}${open}; a command may have changed others.`;
  }
}

/** The first of them, and how many more there are. */
function listed(all: readonly string[]): string {
  const more = all.length > MAX_FILES ? ` and ${all.length - MAX_FILES} more` : "";
  return all.slice(0, MAX_FILES).join(", ") + more;
}

/** How a task ended that failed. */
export const failedWith = (error: string): string => `failed: ${quotedString(error.trim(), MAX_ERROR)}`;

/** How a worker's task ended, for the lead. `stopped`: who or what stopped it. */
export function howEnded({ stop, error }: Pick<WorkerEnd, "stop" | "error">, stopped?: "budget" | "user" | "lead"): string {
  if (stopped) return { budget: "was stopped: the swarm's token budget is used up", user: "was stopped by the user", lead: "was stopped" }[stopped];
  if (stop === "error") return failedWith(error ?? "");
  return stop === "end_turn" ? "finished" : `stopped before it finished (${stop})`;
}

/** A worker's last message as the lead gets it, or another worker: then of at most `max` characters. */
export const lastMessage = (name: string, text: string, max?: number): string =>
  `Its last message:\n<report from="${name}">\n${quoted(cut(text, max))}\n</report>`;

/**
 * The notice for the lead. `head` says how the task ended; `told` is what the user wrote to the worker, but not what it
 * goes on with; `goOn`: the messages it left unread are its next task, else nobody reads them.
 */
export function workerReport(
  name: string,
  head: string,
  end: Pick<WorkerEnd, "stop" | "text" | "unread">,
  changed: ChangedFiles,
  told: readonly string[],
  goOn: boolean,
): string {
  const files = end.stop === "end_turn" ? "" : ` ${changed}`; // one that finished says itself what it did
  const rest = goOn ? ` It has not read ${lastOf(end.unread)} yet and goes on with that now: another report follows.` : "";
  const missed = end.unread.length && !goOn ? ` It did not read ${lastOf(end.unread)}.` : "";
  const user = told.length ? `\nWhile it worked, the user told it (for the task as a whole, this counts as said to you):\n${fromUser(told)}` : "";
  const said = end.text ? `${user ? "\n" : " "}${lastMessage(name, end.text)}` : "";
  return head + files + rest + missed + user + said;
}

/** The notice for the lead when a worker can't go on with the messages it left unread; `told` are the user's among them. */
export function cantGoOn(name: string, unread: readonly WorkerMessage[], told: readonly string[], why: string): string {
  const user = told.length ? `\nThe user had told it (for the task as a whole, this counts as said to you):\n${fromUser(told)}` : "";
  return `Worker ${name} could not go on with ${lastOf(unread)}: ${quoted(why)}${user}`;
}
