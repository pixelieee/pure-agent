// Changing the user's agents: their files in ~/.pure/agents, written so that loadAgents() (agents.ts) reads back the same,
// and the `agents` setting, which goes before the files.
import fs from "node:fs";
import path from "node:path";
import { changeFile, versionIn, versionOf } from "../common/change-file.js";
import { isSetting, readConfig, saveUserConfig, userConfigFile, type PureConfig } from "../config/settings.js";
import type { AgentDef } from "./agents.js";

/** An agent of the user's, to be written. */
export type OwnAgent = Pick<AgentDef, "name" | "description" | "tools" | "model" | "effort"> & { prompt: string };

/** The folder whose files pure writes. ~/.agents/agents is for other programs too, and is only read. */
export const ownAgentsDir = (home: string): string => path.join(home, "agents");

/** Whether an agent's file is one that pure may write. */
export const isOwn = (home: string, agent: Pick<AgentDef, "source" | "file">): agent is AgentDef & { file: string } =>
  agent.source === "user" && agent.file !== undefined && path.dirname(agent.file) === ownAgentsDir(home);

/** Windows takes these for devices, also with an extension. */
const DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/;

/** The file of an agent. A description that YAML could take for something else goes into a block. */
export function agentText({ name, description, tools, model, effort, prompt }: OwnAgent): string {
  const said = description.replace(/\s+/g, " ").trim();
  const head = [
    `name: ${name}`,
    /^[A-Za-z][\w ,.;()/-]*$/.test(said) ? `description: ${said}` : `description: >-\n  ${said}`,
    ...(tools ? [`tools: ${tools.join(", ")}`.trim()] : []),
    ...(model ? [`model: ${model}`] : []),
    ...(effort ? [`effort: ${effort}`] : []),
  ];
  return `---\n${head.join("\n")}\n---\n${prompt.trim()}\n`;
}

/**
 * Write an agent to its file. `was` is the one that it replaces, also under another name; without it the agent is new, and
 * a file that is there is not written over. With a `version`, the file of `was` must still have it. Throws a message for
 * the user, with nothing changed.
 */
export function saveAgentFile(home: string, agent: OwnAgent, was?: { name: string; file: string }, version?: string | null): void {
  if (DEVICE.test(agent.name)) throw new Error(`${agent.name} can't be the name of a file on Windows: use another name`);
  const text = agentText(agent);
  const file = was?.name === agent.name ? was.file : path.join(ownAgentsDir(home), `${agent.name}.md`);
  if (was && path.relative(was.file, file) === "") return changeFile(file, () => text, version);
  const before = was && version === undefined ? versionIn(was.file) : version;
  if (was) checkVersion(was.file, before);
  changeFile(file, (there) => {
    if (there !== undefined) throw new Error(`there is a file ${file} already: use another name, or move it away`);
    return text;
  });
  if (!was) return;
  try {
    checkVersion(was.file, before); // again: somebody may have changed it while the new one was written
  } catch (err) {
    if (versionIn(file) === versionOf(text)) fs.rmSync(file, { force: true });
    throw err;
  }
  fs.rmSync(was.file, { force: true });
}

/** Delete an agent's file; `version` as above. */
export function removeAgentFile(file: string, version?: string | null): void {
  checkVersion(file, version);
  fs.rmSync(file, { force: true });
}

function checkVersion(file: string, version: string | null | undefined): void {
  if (version !== undefined && versionIn(file) !== version)
    throw new Error(`${file} has changed since it was read; nothing was saved: read it again, then try again`);
}

/** Fields of an agent in the `agents` setting: null removes one, and undefined leaves it as it is. */
export interface AgentChange {
  model?: string | null;
  effort?: string | null;
}

/** Change what the user's `agents` setting says of an agent. The other agents and settings stay. */
export function changeAgentSetting(home: string, name: string, change: AgentChange): void {
  saveUserConfig(home, ({ agents = {} }) => {
    if (!isSetting("agents", agents)) throw new Error(`"agents" in ${userConfigFile(home)} has a bad value: fix it there first`);
    const { [name]: was, ...others } = agents as NonNullable<PureConfig["agents"]>;
    const { model = was?.model, effort = was?.effort } = change;
    const now = { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
    const next = { ...others, ...(Object.keys(now).length ? { [name]: now } : {}) };
    return { agents: Object.keys(next).length ? next : undefined };
  });
}

/** Drop what the setting says of an agent whose file says it now, or that is gone. */
export function forgetAgentSetting(home: string, name: string): void {
  const { agents } = readConfig(userConfigFile(home));
  if (agents && Object.hasOwn(agents, name)) changeAgentSetting(home, name, { model: null, effort: null });
}
