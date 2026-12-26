// Skills: directories holding a SKILL.md (the Agent Skills format) that the model loads when a task calls for
// them. The agent lists their names and descriptions once, at the end of the system prompt; the `skill` tool
// returns one's instructions when the model asks. Discovery is the app's (see @pure-agent/code's loadSkills).
import fs from "node:fs";
import path from "node:path";
import { startOf } from "./cut.js";
import { ToolError, type Tool } from "./types.js";

export interface Skill {
  /** At most 64 characters. */
  name: string;
  /** When to use it: what the model reads in the listing. Cut to 1,024 characters there, ending in "…". */
  description: string;
  /** Absolute directory holding SKILL.md. */
  dir: string;
  /** False: only the user can invoke it (disable-model-invocation); it isn't listed. Default true. */
  modelInvocable?: boolean;
}

const MAX_DESCRIPTION = 1024;
const MAX_BODY = 100_000;
const MAX_FILES = 10;

/** The listing's budget in characters: 2% of the context window, 2,000 to 5,000 tokens; 8,000 when unknown. */
export function skillBudgetChars(contextWindow?: number): number {
  if (!contextWindow) return 8000;
  return 4 * Math.min(5000, Math.max(2000, Math.round(0.02 * contextWindow)));
}

const invocable = (skills: readonly Skill[]) => skills.filter((s) => s.modelInvocable !== false);
const describe = (s: Skill) => {
  const d = s.description.replace(/\s+/g, " ").trim();
  return d.length <= MAX_DESCRIPTION ? d : `${startOf(d, MAX_DESCRIPTION - 1)}…`;
};

/**
 * The listing for the system prompt. Every name is listed; descriptions are added whole, in order, while they
 * fit in `budgetChars`, and the rest are listed by name only. `nameOnly` counts those.
 */
export function formatSkills(skills: readonly Skill[], budgetChars: number): { text: string; nameOnly: number } {
  const list = invocable(skills);
  if (!list.length) return { text: "", nameOnly: 0 };
  let left = budgetChars - list.reduce((n, s) => n + s.name.length + 3, 0);
  let nameOnly = 0;
  const lines = list.map((s) => {
    const d = describe(s);
    if (d && d.length + 2 <= left) {
      left -= d.length + 2;
      return `- ${s.name}: ${d}`;
    }
    nameOnly++;
    return `- ${s.name}`;
  });
  return {
    text: [
      "# Skills",
      "Skills are instructions for particular kinds of task. When a task matches one, load it with the skill tool before you start, and follow it.",
      "<available_skills>",
      ...lines,
      ...(nameOnly ? ["(Some skills are listed by name only, to save space: load one by name to read it.)"] : []),
      "</available_skills>",
    ].join("\n"),
    nameOnly,
  };
}

/** SKILL.md's text without its frontmatter. */
export function skillBody(text: string): string {
  return text
    .replace(/^﻿/, "")
    .replace(/^---\r?\n[\s\S]*?\r?\n---[ \t]*(\r?\n|$)/, "")
    .replace(/\r\n/g, "\n")
    .trim();
}

/** Files of a skill besides SKILL.md, relative and sorted; at most `max` (and the total count). */
function filesOf(dir: string, max: number): { files: string[]; total: number } {
  const out: string[] = [];
  const walk = (rel: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const p = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        if (depth < 3) walk(p, depth + 1);
      } else if (p !== "SKILL.md") out.push(p);
    }
  };
  walk("", 0);
  return { files: out.slice(0, max), total: out.length };
}

/** What the model gets when it loads a skill (or the user invokes one). */
export function skillText(skill: Skill, args?: string): string {
  let body: string;
  try {
    body = skillBody(fs.readFileSync(path.join(skill.dir, "SKILL.md"), "utf8"));
  } catch (err) {
    throw new ToolError(`Cannot read the skill ${skill.name}: ${err instanceof Error ? err.message : String(err)}`);
  }
  const file = path.join(skill.dir, "SKILL.md");
  if (body.length > MAX_BODY) body = `${startOf(body, MAX_BODY)}\n[truncated: ${MAX_BODY} of ${body.length} characters; read ${file} for the rest]`;
  const { files, total } = filesOf(skill.dir, MAX_FILES);
  return [
    `<skill name="${skill.name}">`,
    body,
    "</skill>",
    "",
    `Base directory: ${skill.dir} (paths in the skill are relative to it)`,
    ...(files.length ? [`Files: ${files.join(", ")}${total > files.length ? `, and ${total - files.length} more` : ""}`] : []),
    ...(args?.trim() ? ["", `Arguments: ${args.trim()}`] : []),
  ].join("\n");
}

/** The tool the model loads skills with. `skills` is read at each call, so a reloaded set applies. */
export function skillTool(skills: () => readonly Skill[]): Tool<{ name: string; args?: string }> {
  return {
    name: "skill",
    description:
      "Load a skill listed under available_skills in the system prompt: its instructions, and the directory its files are in. Load the skill before starting a task it applies to.",
    permission: "read",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "The skill's name, as listed" },
        args: { type: "string", description: "Optional: what the skill is for this time" },
      },
      required: ["name"],
    },
    async run({ name, args }) {
      const all = skills();
      const skill = invocable(all).find((s) => s.name === name);
      if (skill) return skillText(skill, args);
      if (all.some((s) => s.name === name)) throw new ToolError(`The skill ${name} can only be invoked by the user.`);
      const near = invocable(all)
        .map((s) => s.name)
        .filter((n) => n.includes(name) || name.includes(n) || n.split(/[-_]/).some((w) => w.length > 2 && name.includes(w)))
        .slice(0, 3);
      throw new ToolError(`No skill named ${name}.${near.length ? ` Did you mean ${near.join(", ")}?` : ""}`);
    },
  };
}

/** The notice for a changed skill set, or "" when nothing the model can load changed. */
export function skillsChange(before: readonly Skill[], after: readonly Skill[]): string {
  const was = new Map(invocable(before).map((s) => [s.name, s]));
  const now = new Map(invocable(after).map((s) => [s.name, s]));
  const added = [...now.values()].filter((s) => !was.has(s.name));
  const changed = [...now.values()].filter((s) => was.has(s.name) && (describe(was.get(s.name)!) !== describe(s) || was.get(s.name)!.dir !== s.dir));
  const removed = [...was.keys()].filter((n) => !now.has(n));
  if (!added.length && !changed.length && !removed.length) return "";
  return [
    "The available skills changed:",
    ...added.map((s) => `- added ${s.name}: ${describe(s)}`),
    ...changed.map((s) => `- changed ${s.name}: ${describe(s)}`),
    ...removed.map((n) => `- removed ${n}: it can no longer be loaded`),
  ].join("\n");
}
