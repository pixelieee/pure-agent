// Sub-agents: one `agent` tool the model calls with {agent, task}. Each call runs a fresh agent (an empty
// context) with the agent's tools, under the same approvals and hooks, and returns its final answer. Built in:
// `explore` (read and search only) and `general` (the caller's tools). Your own come from .agents/agents/*.md.
import { ASK_USER } from "./ask-user.js";
import { CHECKLIST } from "./checklist.js";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { toolsByName, ToolError, type Agent, type Tool, type ToolContext } from "@pure-agent/core";
import { decodeText, parseFrontmatter } from "../config/skills.js";

export interface AgentDef {
  name: string;
  description: string;
  /** Tool names; undefined: the caller's tools. */
  tools?: string[];
  /** Added to the system prompt. */
  prompt?: string;
  source: "builtin" | "project" | "user";
  file?: string;
  /** Leave out the project's instruction files and skills (explore: it only reads). */
  lean?: boolean;
}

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

const KNOWN = new Set(["name", "description", "tools"]);

/** Agent files: .agents/agents/*.md from `cwd` up to the repository root, then ~/.pure/agents and ~/.agents/agents. */
export function loadAgents(o: { cwd: string; home: string; userHome?: string }): { agents: AgentDef[]; diagnostics: string[] } {
  const userHome = o.userHome ?? os.homedir();
  const dirs: { dir: string; source: AgentDef["source"] }[] = [];
  for (let dir = path.resolve(o.cwd); ; ) {
    dirs.push({ dir: path.join(dir, ".agents", "agents"), source: "project" });
    if (fs.existsSync(path.join(dir, ".git")) || path.dirname(dir) === dir || dir === userHome) break;
    dir = path.dirname(dir);
  }
  dirs.push({ dir: path.join(o.home, "agents"), source: "user" }, { dir: path.join(userHome, ".agents", "agents"), source: "user" });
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
      const text = decodeText(fs.readFileSync(file));
      const fm = parseFrontmatter(text);
      if (!fm) {
        diagnostics.push(`${file}: no frontmatter (--- name, description ---), skipped`);
        continue;
      }
      const unknown = Object.keys(fm).filter((k) => !KNOWN.has(k));
      if (unknown.length) {
        diagnostics.push(`${file}: ${unknown.map((k) => `"${k}"`).join(", ")} not supported, skipped (supported: name, description, tools)`);
        continue;
      }
      const name = (fm.name || path.basename(f, ".md")).trim();
      if (!/^[a-z0-9][a-z0-9_-]{0,39}$/.test(name)) {
        diagnostics.push(`${file}: bad name "${name}" (lowercase letters, digits, - and _), skipped`);
        continue;
      }
      if (!fm.description?.trim()) {
        diagnostics.push(`${file}: no description, skipped`);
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
      if (taken.has(name)) {
        diagnostics.push(`${file}: "${name}" is already ${taken.get(name) === "built in" ? "built in" : `in ${taken.get(name)}`}, skipped`);
        continue;
      }
      taken.set(name, file);
      const prompt = text.replace(/^---\n[\s\S]*?\n---[ \t]*\n?/, "").trim();
      agents.push({
        name,
        description: fm.description.replace(/\s+/g, " ").trim(),
        ...(tools ? { tools } : {}),
        ...(prompt ? { prompt } : {}),
        source,
        file,
      });
    }
  }
  return { agents, diagnostics };
}

/**
 * The `agent` tool. `parent()` is the agent of the session now (it changes with /model); `system` is the
 * system prompt the session's agents start from. Read-only agents run in parallel; the others one at a time.
 */
export function agentTool(defs: readonly AgentDef[], parent: () => Agent, system: () => string): Tool<{ agent: string; task: string }> {
  const byName = new Map(defs.map((d) => [d.name, d]));
  // One asTool() per agent and parent, so each run gets its own path (explore#1, explore#2, …).
  const made = new WeakMap<Agent, Map<string, Tool<{ task: string }>>>();
  let writer: Promise<unknown> = Promise.resolve();
  const toolOf = (def: AgentDef): Tool<{ task: string }> => {
    const p = parent();
    let m = made.get(p);
    if (!m) made.set(p, (m = new Map()));
    let t = m.get(def.name);
    if (!t) {
      // A sub-agent answers in text: the session's structured_output (--json-schema) is not its to call.
      const tools = (def.tools ? def.tools.map((n) => toolsByName[n]!) : p.tools).filter(
        (x) => !x.spawns && x.name !== "structured_output" && x.name !== ASK_USER && x.name !== CHECKLIST,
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
        ...(def.lean ? { instructions: undefined, skills: [] } : {}),
        // A fixed tool list gets no MCP tools: tool_call would make a read-only agent an exec one.
        ...(def.tools ? { deferred: undefined } : {}),
      });
      t = worker.asTool({ name: def.name, description: def.description });
      m.set(def.name, t);
    }
    return t;
  };
  const listing = defs.map((d) => `- ${d.name}: ${d.description}`).join("\n");
  return {
    name: "agent",
    description: [
      "Start a sub-agent for a self-contained task. It starts with an empty context: put everything it needs in the task. You see only its final answer.",
      "Use one to keep a long search or a side task out of your own context, or several read-only ones at once for independent questions. At most 4 run at once; sub-agents can't start their own.",
      "Agents:",
      listing,
    ].join("\n"),
    // Starting one needs no approval of its own: what it does is approved call by call, as yours is.
    permission: "read",
    spawns: true,
    inputSchema: {
      type: "object",
      properties: {
        agent: { type: "string", enum: defs.map((d) => d.name), description: "Which agent" },
        task: { type: "string", description: "The complete task, with all the context it needs" },
      },
      required: ["agent", "task"],
    },
    async run({ agent, task }, ctx: ToolContext) {
      const def = byName.get(agent);
      if (!def) throw new ToolError(`No agent named ${agent}. Agents: ${defs.map((d) => d.name).join(", ")}`);
      const tool = toolOf(def);
      if (tool.permission === "read") return tool.run({ task }, ctx);
      // Agents that can change things run one at a time.
      const turn = writer.then(() => tool.run({ task }, ctx));
      writer = turn.catch(() => {});
      return turn;
    },
  };
}
