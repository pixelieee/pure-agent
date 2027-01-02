// Sub-agents: one `agent` tool the model calls with {agent, task}. Each call runs a fresh agent (an empty
// context) with the agent's tools, under the same approvals and hooks, and returns its final answer. Built in:
// `explore` (read and search only) and `general` (the caller's tools). Your own come from .agents/agents/*.md.
import { ASK_USER } from "./ask-user.js";
import { REMEMBER } from "./remember-tool.js";
import { CHECKLIST } from "./checklist.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EFFORT_LEVELS, type Effort } from "@pure-agent/ai";
import { foregroundTools, toolsByName, type Agent, type Tool, type ToolContext } from "@pure-agent/core";
import type { PureConfig } from "../config/settings.js";
import { decodeText, parseFrontmatter } from "../config/skills.js";
import { AGENT_MODEL } from "./agent-model.js";
import type { AgentSet } from "./agent-set.js";

export interface AgentDef {
  name: string;
  description: string;
  /** Tool names; undefined: the caller's tools. */
  tools?: string[];
  /** Added to the system prompt. */
  prompt?: string;
  /** `provider/model`; undefined: the session's. Never from a project's file. */
  model?: string;
  /** One of EFFORT_LEVELS; undefined: the session's. Never from a project's file. */
  effort?: string;
  /** Where it comes from; a project's comes with the repository. */
  source: "builtin" | "project" | "user";
  file?: string;
  /** Leave out the project's instruction files and skills (explore: it only reads). */
  lean?: boolean;
}

/** Whether both are one file, as the system compares paths: on Windows without regard to letter case. */
const sameFile = (a: string | undefined, b: string | undefined) => a === b || (!!a && !!b && path.relative(a, b) === "");

/** Whether both are the same agent, maybe with changes. The name alone does not say so: another file can take it. */
export const sameAgent = (a: Pick<AgentDef, "name" | "file">, b: Pick<AgentDef, "name" | "file">): boolean =>
  a.name === b.name && sameFile(a.file, b.file);

export const BUILTIN_AGENTS: AgentDef[] = [
  {
    name: "explore",
    description:
      "Reads and searches the code to answer a question (where something is, how it works); can't edit files or run commands. Several can run at once.",
    tools: ["read", "ls", "glob", "grep"],
    prompt:
      "You are a sub-agent exploring code to answer the question in the task. Answer with what you found, citing file paths and line numbers, as briefly as the question allows.",
    source: "builtin",
    lean: true,
  },
  {
    name: "general",
    description: "Does a self-contained task with the same tools as you, in a fresh context, and reports back. One runs at a time.",
    prompt:
      "You are a sub-agent doing one self-contained task for another agent, which sees only your final message. Finish the task, then report what you did and found, briefly.",
    source: "builtin",
  },
];

/** A name that an agent can have. */
export const AGENT_NAME = /^[a-z0-9][a-z0-9_-]{0,39}$/;

const KNOWN = ["name", "description", "tools", "model", "effort"];

/**
 * Agent files: .agents/agents/*.md from `cwd` up to the repository root, then ~/.pure/agents and ~/.agents/agents. A
 * project's `model` and `effort` are left out with a warning: which provider gets the work, and at what price, is the
 * user's to say.
 */
export function loadAgents(o: { cwd: string; home: string; userHome?: string }): { agents: AgentDef[]; diagnostics: string[] } {
  const userHome = o.userHome ?? os.homedir();
  // Compared as the file system names it: letter case on Windows, or a link, can spell the same directory another way.
  const real = (dir: string) => {
    try {
      return fs.realpathSync.native(dir);
    } catch {
      return dir;
    }
  };
  // An empty HOME or a relative one would name a folder of the project, whose agents are not the user's.
  const hasHome = path.isAbsolute(userHome);
  const realHome = real(userHome);
  const dirs: { dir: string; source: AgentDef["source"] }[] = [];
  // The home directory's own .agents is the user's, also for a directory below it that is in no repository.
  for (let dir = path.resolve(o.cwd); !hasHome || path.relative(real(dir), realHome) !== ""; ) {
    dirs.push({ dir: path.join(dir, ".agents", "agents"), source: "project" });
    if (fs.existsSync(path.join(dir, ".git")) || path.dirname(dir) === dir) break;
    dir = path.dirname(dir);
  }
  dirs.push({ dir: path.join(o.home, "agents"), source: "user" });
  if (hasHome) dirs.push({ dir: path.join(userHome, ".agents", "agents"), source: "user" });
  const agents: AgentDef[] = [];
  const diagnostics: string[] = [];
  const taken = new Map<string, string>(BUILTIN_AGENTS.map((a) => [a.name, "built in"]));
  for (const { dir, source } of dirs) {
    let names: string[];
    try {
      names = fs
        .readdirSync(dir)
        .filter((f) => f.endsWith(".md"))
        .sort();
    } catch {
      continue;
    }
    for (const f of names) {
      const file = path.join(dir, f);
      let text: string;
      try {
        text = decodeText(fs.readFileSync(file));
      } catch (err) {
        diagnostics.push(`${file}: cannot read it (${(err as Error).message}), skipped`);
        continue;
      }
      const fm = parseFrontmatter(text);
      if (!fm) {
        diagnostics.push(`${file}: no frontmatter (--- name, description ---), skipped`);
        continue;
      }
      const unknown = Object.keys(fm).filter((k) => !KNOWN.includes(k));
      if (unknown.length) {
        diagnostics.push(`${file}: ${unknown.map((k) => `"${k}"`).join(", ")} not supported, skipped (supported: ${KNOWN.join(", ")})`);
        continue;
      }
      const name = (fm.name || path.basename(f, ".md")).trim();
      if (!AGENT_NAME.test(name)) {
        diagnostics.push(`${file}: bad name "${name}" (lowercase letters, digits, - and _), skipped`);
        continue;
      }
      if (!fm.description?.trim()) {
        diagnostics.push(`${file}: no description, skipped`);
        continue;
      }
      if (/^tools:[ \t]*(#.*)?\n(\s*#.*\n)*\s*-/m.test(text.slice(0, text.indexOf("\n---", 3)))) {
        diagnostics.push(`${file}: "tools" is one line, with commas between the names, as in "tools: read, grep", skipped`);
        continue;
      }
      const tools = fm.tools
        ?.split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      const bad = tools?.filter((t) => !Object.hasOwn(toolsByName, t));
      if (bad?.length) {
        diagnostics.push(`${file}: unknown tool${bad.length === 1 ? "" : "s"} ${bad.join(", ")}, skipped`);
        continue;
      }
      const { model, effort } = fm;
      const theirs = source === "project" ? ["model", "effort"].filter((k) => fm[k] !== undefined) : [];
      if (!theirs.length && model !== undefined && !AGENT_MODEL.test(model)) {
        diagnostics.push(`${file}: the model "${model}" needs its provider before it, as in openai/${model || "<id>"}, skipped`);
        continue;
      }
      if (!theirs.length && effort !== undefined && !EFFORT_LEVELS.includes(effort as Effort)) {
        diagnostics.push(`${file}: effort must be one of ${EFFORT_LEVELS.join(", ")} (got "${effort}"), skipped`);
        continue;
      }
      if (taken.has(name)) {
        diagnostics.push(`${file}: "${name}" is already ${taken.get(name) === "built in" ? "built in" : `in ${taken.get(name)}`}, skipped`);
        continue;
      }
      if (theirs.length)
        diagnostics.push(
          `${file}: ${theirs.map((k) => `"${k}"`).join(" and ")} only count in your own agents (${path.join(o.home, "agents")}), ignored`,
        );
      taken.set(name, file);
      const prompt = text.replace(/^---\n[\s\S]*?\n---[ \t]*\n?/, "").trim();
      agents.push({
        name,
        description: fm.description.replace(/\s+/g, " ").trim(),
        ...(tools ? { tools } : {}),
        ...(prompt ? { prompt } : {}),
        ...(model !== undefined && !theirs.length ? { model } : {}),
        ...(effort !== undefined && !theirs.length ? { effort } : {}),
        source,
        file,
      });
    }
  }
  return { agents, diagnostics };
}

/**
 * These agents with what the user's `agents` setting says of them, which goes before their files. Only for built-in agents
 * and the user's own: a project may have one of the same name, and that is not the one that the user chose a model for.
 */
export function withSettings(
  agents: readonly AgentDef[],
  settings: NonNullable<PureConfig["agents"]> = {},
): { agents: AgentDef[]; diagnostics: string[] } {
  const diagnostics: string[] = [];
  for (const name of Object.keys(settings)) {
    const agent = agents.find((a) => a.name === name);
    if (!agent) diagnostics.push(`the "agents" setting has ${name}, and there is no agent of that name`);
    else if (agent.source === "project")
      diagnostics.push(`the "agents" setting for ${name} doesn't count here: this project has its own ${name} (${agent.file})`);
  }
  const own = (a: AgentDef) => (a.source !== "project" && Object.hasOwn(settings, a.name) ? { ...a, ...settings[a.name] } : a);
  return { agents: agents.map(own), diagnostics };
}

/** A model that does not know of pure's swarm looks for one elsewhere when the user asks: in a skill, or another program. */
const SWARM_IS_OFF =
  "pure has a swarm of its own too: workers that edit side by side while you lead them. It is off, and only the user can turn it on: with /swarm <task> in an interactive session, by starting pure with `--swarm`, or in the app that runs pure. When the user asks for a swarm, do the task with the agents below and say in your answer how to turn it on. Skills and programs that start agents elsewhere are not what they mean, unless the user or the user's instructions name one.";

/**
 * The `agent` tool, while swarm mode is off (its place is taken by swarm-tools.ts then). `parent()` is the agent of the session now (it changes with /model); `system` is the
 * system prompt the session's agents start from. Read-only agents run in parallel; the others one at a time.
 */
export function agentTool(agents: AgentSet, parent: () => Agent, system: () => string): Tool<{ agent: string; task: string }> {
  // The runs of each agent under a parent, by name: each gets its own path (explore#1, explore#2, …).
  const runs = new WeakMap<Agent, Map<string, number>>();
  let writer: Promise<unknown> = Promise.resolve();
  // Made anew at each start, so that the agent and its provider are as they are now.
  const toolOf = (def: AgentDef): Tool<{ task: string }> => {
    const p = parent();
    const model = agents.own(def);
    // A sub-agent answers in text: the session's structured_output (--json-schema) is not its to call.
    const tools = (def.tools ? def.tools.map((n) => toolsByName[n]!) : foregroundTools(p.tools)).filter(
      (x) => !x.spawns && x.name !== "structured_output" && x.name !== ASK_USER && x.name !== CHECKLIST && x.name !== REMEMBER,
    );
    const worker = p.fork({
      name: def.name,
      tools,
      system: def.prompt ? `${system()}\n\n${def.prompt}` : system(),
      // --append-system-prompt is for the session's own agent.
      appendSystem: undefined,
      // The caller's approvals and hooks apply through the call; the worker adds none of its own.
      canUseTool: undefined,
      hooks: undefined,
      ...model?.options,
      ...(def.lean ? { instructions: undefined, skills: [] } : {}),
      // A fixed tool list gets no MCP tools: tool_call would make a read-only agent an exec one.
      ...(def.tools ? { deferred: undefined } : {}),
    });
    let numbers = runs.get(p);
    if (!numbers) runs.set(p, (numbers = new Map()));
    const count = () => {
      const n = (numbers.get(def.name) ?? 0) + 1;
      numbers.set(def.name, n);
      return n;
    };
    return worker.asTool({ name: def.name, description: def.description, count });
  };
  return {
    name: "agent",
    get description() {
      return [
        "Start a sub-agent for a self-contained task. It starts with an empty context: put everything it needs in the task. You see only its final answer.",
        "Use one to keep a long search or a side task out of your own context, or several read-only ones at once for independent questions. At most 4 run at once; sub-agents can't start their own.",
        SWARM_IS_OFF,
        "Agents:",
        ...agents.offered.map((d) => `- ${d.name}: ${d.description}`),
      ].join("\n");
    },
    // Starting one needs no approval of its own: what it does is approved call by call, as yours is.
    permission: "read",
    spawns: true,
    get inputSchema() {
      return {
        type: "object" as const,
        properties: {
          agent: { type: "string" as const, enum: agents.offered.map((d) => d.name), description: "Which agent" },
          task: { type: "string" as const, description: "The complete task, with all the context it needs" },
        },
        required: ["agent", "task"],
      };
    },
    async run({ agent, task }, ctx: ToolContext) {
      const tool = toolOf(agents.chosen(agent));
      if (tool.permission === "read") return tool.run({ task }, ctx);
      // Agents that can change things run one at a time.
      const turn = writer.then(() => tool.run({ task }, ctx));
      writer = turn.catch(() => {});
      return turn;
    },
  };
}
