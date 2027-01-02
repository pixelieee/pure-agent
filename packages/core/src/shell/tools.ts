// The model's side of background commands: the shell tool with a choice to let a command go on, and two to look at one and
// to stop it.
import { SHELL_TEXT, shell, shellResult, type ShellInput } from "../tools/shell.js";
import { ToolError, type Tool } from "../types.js";
import type { BackgroundCommands } from "./background-commands.js";
import { goesOn, look, notRun, stopped } from "./words.js";

/** How long a call waits for its command, unless it says so itself. */
const WAIT_S = 120;
/** How long a look waits for the end: an answer at once would have a model that wants the end ask again and again. */
const LOOK_S = 60;

type BackgroundInput = ShellInput & { background?: boolean; service?: boolean };

const ID: Tool["inputSchema"] = { type: "object", properties: { id: { type: "string" } }, required: ["id"] };

/** The commands are of the agent that has them as its background work: another one that looked at an end would take it away from it. */
function mustHave(background?: boolean): void {
  if (!background) throw new ToolError("This agent has no background commands.");
}

/** The tools that backgroundTools() made, each with what an agent without background commands has in its place. */
const made = new WeakMap<Tool, Tool[]>();

/**
 * `tools` for an agent without background commands: with the plain `shell`, which stops its command when the time is up. Give
 * these to a fork and to a sub-agent, as nothing would tell them of an end. Only the tools of a BackgroundCommands itself are
 * replaced: one that you wrapped stays as it is, so wrap what this returns.
 */
export const foregroundTools = (tools: readonly Tool[]): Tool[] => tools.flatMap((t) => made.get(t) ?? [t]);

/** The three tools for one conversation's commands. */
export function backgroundTools(commands: BackgroundCommands): Tool[] {
  const run: Tool<BackgroundInput> = {
    name: shell.name,
    description:
      `${SHELL_TEXT.what} A call waits ${WAIT_S} seconds for its command, or timeout_seconds; a command that has not ended by then goes on in the background. ` +
      "While a call waits, nothing else of yours runs, also not the calls beside it in the same turn. " +
      "When a background command ends, you get a notice with its exit code and the end of its output, also after you have ended your turn. " +
      SHELL_TEXT.cut,
    permission: shell.permission,
    inputSchema: {
      type: "object",
      properties: {
        ...(shell.inputSchema.properties as Record<string, unknown>),
        timeout_seconds: {
          type: "integer",
          minimum: 1,
          maximum: 3600,
          description: `How long to wait for the command, default ${WAIT_S}. With background, the time after which it is stopped, default 3600.`,
        },
        background: {
          type: "boolean",
          description:
            "Return at once, and let the command go on. For one that takes longer than about a minute and whose result your next steps do not need.",
        },
        service: {
          type: "boolean",
          description:
            "The command does not end by itself (a development server). It runs in the background; the call gives you what it prints at the start, or how it ended if it did. The task does not wait for it, and it goes on after the task, until it is stopped or the conversation is closed.",
        },
      },
      required: ["command"],
    },
    async run(input, ctx) {
      const { command, description, timeout_seconds, service = false } = input;
      const background = service || input.background === true;
      if (!ctx.background) {
        if (background) throw new ToolError("This agent cannot run a command in the background: nothing would take in its end.");
        return shell.run(input, ctx);
      }
      if (background) commands.checkRoom();
      const c = commands.start({ command, service, ...(description ? { description } : {}) }, ctx.exec, background ? undefined : ctx.output);
      if (background) {
        commands.move(c, timeout_seconds === undefined ? undefined : timeout_seconds * 1000);
        if (!service) return goesOn(c.info(), "asked", "");
        await commands.untilStarted(c, ctx.signal);
        if (!c.ended) return goesOn(c.info(), "asked", c.take());
        c.told = true;
        return look(c.info(), c.take());
      }

      const stop = () => void c.stop("task");
      if (ctx.signal.aborted) stop();
      ctx.signal.addEventListener("abort", stop, { once: true });
      let timeIsUp = false;
      const timer = setTimeout(
        () => {
          timeIsUp = true;
          commands.move(c);
        },
        (timeout_seconds ?? WAIT_S) * 1000,
      );
      try {
        await Promise.race([c.done, c.moved]);
        if (!c.inBackground) return shellResult(c.result!);
        ctx.holdRest?.(notRun(c.spec.id));
        return goesOn(c.info(), timeIsUp ? "time" : "user", c.take());
      } finally {
        clearTimeout(timer);
        ctx.signal.removeEventListener("abort", stop);
      }
    },
  };

  const output: Tool<{ id: string; wait_seconds?: number }> = {
    name: "shell_output",
    description:
      "Look at a background command: whether it is running, and what it printed since you last looked. Its end is told to you without this.",
    permission: "read",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        wait_seconds: {
          type: "integer",
          minimum: 0,
          maximum: 600,
          description: `The answer comes when the command ends, or after this time. Default ${LOOK_S}, and 0 for a service.`,
        },
      },
      required: ["id"],
    },
    async run({ id, wait_seconds }, { signal, background }) {
      mustHave(background);
      const c = commands.find(id);
      await commands.untilEnd(c, (wait_seconds ?? (c.spec.service ? 0 : LOOK_S)) * 1000, signal);
      if (c.ended) c.told = true;
      return look(c.info(), c.take());
    },
  };

  const stop: Tool<{ id: string }> = {
    name: "shell_stop",
    description: "Stop a background command, with everything it started.",
    permission: "read",
    mayChange: true,
    inputSchema: ID,
    async run({ id }, { background }) {
      mustHave(background);
      const c = commands.find(id);
      await commands.stopCommand(id, "model");
      c.told = true;
      return stopped(c.info(), c.take());
    },
  };
  made
    .set(run as Tool, [shell])
    .set(output as Tool, [])
    .set(stop as Tool, []);
  return [run, output, stop];
}
