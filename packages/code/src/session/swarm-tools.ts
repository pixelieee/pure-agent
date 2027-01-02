// The lead's tools in swarm mode: `agent` starts a worker, `send` writes to one, `stop` ends its task, `report` reads all of its last message. They take the
// place of the in-process `agent` tool (agents.ts) while the swarm is on.
import type { Tool } from "@pure-agent/core";
import type { AgentDef } from "./agents.js";
import type { Swarm } from "./swarm.js";

const text = (description: string) => ({ type: "string" as const, description });

/** The tools for a swarm whose workers can have the roles that `offered` gives, the default first. Asked at each request. */
export function swarmTools(swarm: Swarm, offered: () => readonly AgentDef[]): Tool[] {
  const agent: Tool<{ name: string; task: string; role?: string; title?: string; after?: string[]; worktree?: boolean }> = {
    name: "agent",
    get description() {
      return [
        "Start a worker on a self-contained task. It runs beside you in its own process and starts with an empty context: put everything it needs in the task. This returns at once; the worker's final message reaches you later as a notice.",
        "Start several in one message to have them work at the same time. One that builds on the work of others names them in `after`: it waits, starts by itself when they are done, and has their last messages before its task. Past the limit of workers at once, one waits for room. When you have nothing else to do, end your turn: the next report wakes you. Never poll or sleep. Workers can't start their own, and share your directory: workers that edit at the same time need different files" +
          (swarm.hasWorktrees ? ", or `worktree`." : "."),
        "Roles:",
        ...offered().map((r) => `- ${r.name}: ${ROLE_TEXT[r.name] ?? r.description}`),
      ].join("\n");
    },
    // Starting one needs no approval of its own: what it does is approved call by call, as yours is.
    permission: "read",
    spawns: true,
    get inputSchema() {
      const roles = offered();
      return {
        type: "object" as const,
        properties: {
          name: text("A short name for the worker, such as parser or test-fixes: lowercase letters, digits, - and _"),
          title: text("What it does in a few words, for the user and in their language, such as Fix the date parser. Always give one"),
          task: text("The complete task, with all the context it needs"),
          after: {
            type: "array" as const,
            items: { type: "string" as const },
            description: "The names of workers, started before or in the same message above this call, that have to be done first",
          },
          ...(swarm.hasWorktrees ? { worktree: { type: "boolean" as const, description: WORKTREE } } : {}),
          role: { type: "string" as const, enum: roles.map((r) => r.name), description: `Default: ${roles[0]!.name}` },
        },
        required: ["name", "task"],
      };
    },
    // Calls of one message run in their order up to the first wait, and start() has none: one can name another above it.
    run: async ({ name, task, role, title, after, worktree }, ctx) => swarm.start(name, task, role, ctx, title, after, worktree === true),
  };
  const send: Tool<{ to: string; message: string }> = {
    name: "send",
    description:
      "Send a worker a message. A busy worker reads it at its next step; one that has finished goes on from its earlier work, with its context kept, and reports again.",
    permission: "read",
    mayChange: true,
    inputSchema: {
      type: "object",
      properties: { to: text("The worker's name"), message: text("What to tell it") },
      required: ["to", "message"],
    },
    run: async ({ to, message }, ctx) => swarm.send(to, message, ctx),
  };
  const stop: Tool<{ to: string }> = {
    name: "stop",
    description: "Stop a worker's task, when it is no longer needed or going wrong. What it changed stays, and send can start it again.",
    permission: "read",
    mayChange: true,
    inputSchema: { type: "object", properties: { to: text("The worker's name") }, required: ["to"] },
    run: async ({ to }) => swarm.stopWorker(to),
  };
  const report: Tool<{ name: string; task?: number; offset?: number }> = {
    name: "report",
    description: "Read all of a worker's last message in a task, when its notice says that characters were left out and you need them.",
    permission: "read",
    inputSchema: {
      type: "object",
      properties: {
        name: text("The worker's name"),
        task: { type: "integer", description: "The number of the task, as the notice has it. Default: the last one that ended" },
        // Not `from`: a notice has the worker's name under that word, and a model gave it here.
        offset: { type: "integer", description: "The character to begin at, for a very long one. Default: 0" },
      },
      required: ["name"],
    },
    run: async ({ name, task, offset }) =>
      swarm.report(name, Math.max(0, Math.floor(Number(offset) || 0)), task === undefined ? undefined : Math.floor(Number(task) || 0)),
  };
  return [agent, send, stop, report] as Tool[];
}

const WORKTREE =
  "Have it work in its own git worktree, for a part that touches the same files as another. It is made from the last commit: without changes that are not committed, and without files that git ignores, such as installed packages. What it changes stays there until you merge it; its notice says where. It is removed when the swarm ends, once your last commit has all of it. Default: false";

/** The built-in agents' descriptions say how many run at once in-process; as workers that is different. */
const ROLE_TEXT: Record<string, string> = {
  general: "The same tools as you.",
  explore: "Reads and searches the code to answer a question (where something is, how it works); can't edit files or run commands.",
};
