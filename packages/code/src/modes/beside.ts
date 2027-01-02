// What goes on beside the agent's turns, as the terminal shows it: a swarm's workers and background commands.
import type { CommandInfo } from "@pure-agent/core";
import { duration } from "@pure-agent/tui";
import { safe } from "../common/terminal-text.js";
import type { AgentSession } from "../session/agent-session.js";
import { workersNow } from "./swarm-table.js";

/** The rows under the status line, and what the agent waits for when it has nothing else to do. */
export interface Beside {
  rows: { name: string; doing: string }[];
  waiting?: "workers" | "background commands";
}

/** What a command is for, in one line: the model's words for it, or the command itself. */
const purpose = (c: CommandInfo): string =>
  safe(c.description || c.command)
    .replace(/\s+/g, " ")
    .trim();

/** How a command ended; undefined while it runs. */
function endOf(c: CommandInfo): string | undefined {
  if (c.endedAt === undefined) return undefined;
  if (c.stoppedBy === "limit") return "stopped at its time limit";
  if (c.stoppedBy) return "stopped";
  return c.exitCode === null ? "ended without an exit code" : `exit code ${c.exitCode}`;
}

/** A command's state and time: "running · 2m 3s", "exit code 1 · 12s". */
export function commandState(c: CommandInfo): string {
  const time = duration((c.endedAt ?? Date.now()) - c.startedAt, false);
  return `${endOf(c) ?? (c.service ? "service, running" : "running")} · ${time}`;
}

/** The line for the user when a command of the background has ended. */
export const commandEnded = (c: CommandInfo): string => `background command ${c.id}: ${commandState(c)} · ${purpose(c)}`;

/** What the line prompt says after a task of each service that goes on: nothing else there shows it. */
export const servicesRunning = (commands: readonly CommandInfo[]): string[] =>
  commands.filter((c) => c.service && c.endedAt === undefined).map((c) => `${c.id} is still running: ${purpose(c)} · /shells stop ${c.id}`);

/** The commands as a table, oldest first. */
export function commandTable(commands: readonly CommandInfo[]): string[] {
  const states = commands.map(commandState);
  const width = Math.max(0, ...states.map((s) => s.length));
  return commands.map((c, i) => `${c.id}  ${states[i]!.padEnd(width)}  ${purpose(c)}`);
}

/** So long a command runs before the key that moves it is shown: most end sooner, and the hint would flicker. */
const HINT_MS = 3_000;

/** Whether a call has waited for its command for a while, which the user may move to the background. */
export const waitsForCommand = ({ commands }: Pick<AgentSession, "commands">): boolean =>
  commands?.waited().some((c) => Date.now() - c.startedAt >= HINT_MS) ?? false;

/**
 * Move the commands that calls wait for to the background. Whether there was one: without, nothing is done, and a look that waits or
 * the start of a service goes on.
 */
export const moveWaited = ({ commands }: Pick<AgentSession, "commands">): boolean =>
  commands !== undefined && commands.waited().length > 0 && commands.moveAll() > 0;

/** What is beside the agent now; undefined when nothing is. A service has no time: it is shown between tasks too, where nothing counts on. */
export function besideNow({ swarm, commands }: Pick<AgentSession, "swarm" | "commands">): Beside | undefined {
  const running = commands?.list().filter((c) => c.endedAt === undefined) ?? [];
  const rows = [
    ...(swarm ? workersNow(swarm.list()) : []),
    ...running.map((c) => ({ name: c.id, doing: `${c.service ? "service" : duration(Date.now() - c.startedAt, false)} · ${purpose(c)}` })),
  ];
  const waiting = waitsFor({ swarm, commands });
  return rows.length ? { rows, ...(waiting && { waiting }) } : undefined;
}

/** What the running task has nothing to do but wait for, if it is so. */
export const waitsFor = ({ swarm, commands }: Pick<AgentSession, "swarm" | "commands">): Beside["waiting"] =>
  swarm?.awaited.length ? "workers" : commands?.awaited ? "background commands" : undefined;
