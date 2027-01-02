// What the model is told about its background commands. Facts only: what is running, how it ended, what it printed.
import { startOf } from "../cut.js";
import type { Command, CommandInfo, MovedBy } from "./command.js";

/** Lines of output in the notice of an end. */
const NOTICE_LINES = 20;
/** Lines of output of each command in progress(). */
const PROGRESS_LINES = 5;
/** Characters of one such line: a progress bar may be a long one. */
const LINE_MAX = 300;
/** Characters of a command that is named in a text. */
const NAME_MAX = 200;

/** "45 s", "3 min 12 s", "1 h 5 min". */
export function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const [h, min] = [Math.floor(s / 3600), Math.floor((s % 3600) / 60)];
  if (h) return min ? `${h} h ${min} min` : `${h} h`;
  return s % 60 ? `${min} min ${s % 60} s` : `${min} min`;
}

/** Output may contain anything, also what looks like the end of a notice. */
export const quoted = (text: string) => text.replace(/<(\/?notice)/gi, "&lt;$1");

/** What is said of a command in a list: what it is for, or else the command itself. */
const titleOf = (c: CommandInfo): string => oneLine(c.description ?? c.command);

/** A text on one line, cut. */
function oneLine(text: string): string {
  const line = text.trim().replace(/\s*\n\s*/g, " ");
  const cut = startOf(line, NAME_MAX);
  return cut === line ? line : `${cut}…`;
}

const took = (c: CommandInfo) => duration((c.endedAt ?? Date.now()) - c.startedAt);

/** How it ended, or that it has not: "is running, for 3 min", "ended with exit code 1, after 12 s". */
export function stateOf(c: CommandInfo): string {
  if (c.endedAt === undefined) return `is running, for ${took(c)}`;
  switch (c.stoppedBy) {
    case "model":
      return `was stopped, after ${took(c)}`;
    case "user":
      return `was stopped by the user, after ${took(c)}`;
    case "task":
      return `was stopped because the task ended, after ${took(c)}`;
    case "limit":
      return `was stopped at its time limit, after ${took(c)}`;
    case undefined:
      return c.exitCode === null ? `ended without an exit code, after ${took(c)}` : `ended with exit code ${c.exitCode}, after ${took(c)}`;
  }
}

/** The result of a call whose command goes on without it. */
export function goesOn(c: CommandInfo, why: MovedBy, soFar: string): string {
  const begin = {
    asked: `Running in the background as ${c.id}.`,
    time: `Not ended after ${took(c)}: it goes on in the background as ${c.id}, so there is no need to start it again.`,
    user: `The user moved it to the background after ${took(c)}, where it goes on as ${c.id}.`,
    message: `The user has written to you, so it goes on in the background as ${c.id}, after ${took(c)}.`,
  }[why];
  const end = c.service
    ? "It is a service: the task does not wait for it, and it goes on after the task."
    : "You get a notice when it ends. To wait for it, end your turn: the task stays open and goes on with the notice. shell_stop ends it earlier.";
  return [`${begin} ${end}`, c.file && `All of its output: ${c.file}`, soFar && `Output so far:\n${soFar}`].filter(Boolean).join("\n\n");
}

/** The result of a later call of the same turn, which the model wrote for after that command. */
export const notRun = (id: string): string => `Not run: the command before it had not ended, and goes on in the background as ${id}.`;

/** What shell_output answers. */
export function look(c: CommandInfo, output: string): string {
  const more = c.endedAt === undefined && !c.service ? " You get a notice when it ends." : "";
  return [`${c.id} ${stateOf(c)}.${more}`, output ? `New output:\n${output}` : "No new output.", c.file && `All of its output: ${c.file}`]
    .filter(Boolean)
    .join("\n\n");
}

/** What shell_stop answers. */
export const stopped = (c: CommandInfo, output: string): string =>
  [`${c.id} ${stateOf(c)}.`, output && `Output since you last looked:\n${output}`, output && c.file && `All of its output: ${c.file}`]
    .filter(Boolean)
    .join("\n\n");

/** The notice that a command has ended; `closed`: it ran until the conversation was closed. */
export function endNotice(command: Command, closed = false): string {
  const c = command.info();
  const how = closed && c.stoppedBy ? "was stopped when the conversation was closed" : stateOf(c);
  const { text, all } = command.last(NOTICE_LINES);
  const output = text ? `${all ? "Its output" : "The end of its output"}:\n${quoted(text)}` : "It printed nothing.";
  const head = [
    `The background command ${c.id} ${how}.`,
    ...(c.description ? [`Purpose: ${quoted(c.description)}`] : []),
    `Command: ${quoted(oneLine(c.command))}`,
    ...(c.file && !all ? [`All of its output: ${c.file}`] : []),
  ];
  return `${head.join("\n")}\n\n${output}`;
}

/** How far the commands are that run now, those of a call that waits too: for an answer beside the run. */
export function progress(commands: Command[]): string {
  const parts = commands.map((command) => {
    const c = command.info();
    const where = command.inBackground ? `${c.id}${c.service ? ", a service" : ""}` : "a call waits for it";
    const last = command
      .last(PROGRESS_LINES)
      .text.split("\n")
      .map((l) => l.trimEnd())
      // A progress bar writes over itself: what it shows now is what follows the last return.
      .map((l) => `  ${quoted(startOf(l.slice(l.lastIndexOf("\r") + 1), LINE_MAX))}`);
    return `- ${quoted(titleOf(c))} (${where}), for ${took(c)}. ${last.join("").trim() ? `It printed last:\n${last.join("\n")}` : "It has printed nothing."}`;
  });
  return `Commands that run now:\n${parts.join("\n")}`;
}

/** What is still running, for a conversation whose beginning was summarized. */
export function stillRunning(commands: CommandInfo[]): string {
  const lines = commands.map((c) => `- ${c.id}${c.service ? " (a service)" : ""}, for ${took(c)}: ${quoted(titleOf(c))}`);
  return `Still running in the background:\n${lines.join("\n")}`;
}
