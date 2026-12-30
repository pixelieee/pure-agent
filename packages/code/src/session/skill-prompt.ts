// "/skill:<name> [text]" in a prompt: the skill's instructions go with it.
import { type Content, isNotice, type TextBlock } from "@pure-agent/ai";
import { type Skill, skillText } from "@pure-agent/core";
import { closestOf } from "../common/closest.js";

const NAMED = /^\/skill:(\S+)\s*([\s\S]*)$/;

/** Whether a prompt runs a skill. Its instructions go with the message that starts a task, not with one sent into it. */
export const namesSkill = (text: string): boolean => NAMED.test(text.trim());

/** `content` with the instructions of the skill that its first text names; as it is when it names none. Throws for a skill that is unknown, or for the model only. */
export function withSkill(content: Content, skills: readonly (Skill & { userInvocable?: boolean })[]): Content {
  const blocks = typeof content === "string" ? [{ type: "text" as const, text: content }] : content;
  const first = blocks.find((b) => b.type === "text" && !isNotice(b)) as TextBlock | undefined;
  const m = first && NAMED.exec(first.text.trim());
  if (!m) return content;
  const skill = skills.find((s) => s.name === m[1]);
  if (!skill) {
    const near = closestOf(
      m[1]!,
      skills.filter((s) => s.userInvocable !== false).map((s) => s.name),
    );
    throw new Error(`no skill named ${m[1]} · ${near ? `did you mean /skill:${near}?` : "/skills lists them"}`);
  }
  if (skill.userInvocable === false) throw new Error(`the skill ${m[1]} is for the model only`);
  return [...blocks, { type: "text", text: skillText(skill, m[2]) }];
}
