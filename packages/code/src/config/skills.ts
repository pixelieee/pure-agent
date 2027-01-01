// Skill discovery: SKILL.md directories (the Agent Skills format) under .agents/skills from the working
// directory up to the repository root, then the user's (~/.pure/skills, ~/.agents/skills), then the
// `skills.paths` setting. The nearest wins a name. The user turns skills off by name in ~/.pure/config.json. Nothing in a skill changes what tools may do.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Skill } from "@pure-agent/core";
import { isObject, readConfig, saveUserConfig, userConfigFile } from "./settings.js";

export interface LoadedSkill extends Skill {
  scope: "project" | "user" | "path";
  /** False: disable-model-invocation... and user-invocable: false. Default true. */
  userInvocable: boolean;
  /** False when the user turned it off: neither the model nor /skill: has it. */
  enabled: boolean;
}

export interface SkillsResult {
  skills: LoadedSkill[];
  /** Problems worth showing: a skipped skill, a shadowed one, an unknown key. */
  diagnostics: string[];
}

const KNOWN = new Set(["name", "description", "license", "compatibility", "metadata", "allowed-tools", "disable-model-invocation", "user-invocable"]);
const MAX_DEPTH = 6;

/** Text of a file in UTF-8 or UTF-16 (with a BOM), CRLF made LF. */
export function decodeText(buf: Buffer): string {
  let s: string;
  if (buf[0] === 0xff && buf[1] === 0xfe) s = buf.subarray(2).toString("utf16le");
  else if (buf[0] === 0xfe && buf[1] === 0xff) s = Buffer.from(buf.subarray(2)).swap16().toString("utf16le");
  else s = buf.toString("utf8").replace(/^﻿/, "");
  return s.replace(/\r\n?/g, "\n");
}

const QUOTED = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*')(?:[ \t]+#.*)?$/;

function unquote(v: string): string {
  if (v.startsWith('"')) {
    try {
      return String(JSON.parse(v));
    } catch {
      return v.slice(1, -1).replace(/\\"/g, '"').replace(/\\n/g, "\n");
    }
  }
  return v.slice(1, -1).replaceAll("''", "'");
}

/** The value on these lines, without quotes and comments. A `#` between quotes is text. */
function scalar(lines: string[]): string {
  const quoted = QUOTED.exec(lines.join(" ").trim());
  if (quoted) return unquote(quoted[1]!);
  return lines
    .map((l) => l.replace(/(^|\s)#.*$/, "").trim())
    .filter(Boolean)
    .join(" ");
}

/**
 * The frontmatter of a SKILL.md between leading `---` lines: top-level `key: value` pairs, quoted values (JSON escapes
 * in double quotes with `\"` and `\n` fallback for non-JSON escapes, `''` in single quotes), indented multiline continuations,
 * `>`/`|` block scalars, and `#` comments outside quotes. After an empty inline value, indented `-` list items and simple
 * unquoted `[\w-]+:` keys are skipped as `""` (other indented forms, such as quoted or dotted keys, are read as multiline text).
 * Null when there is no frontmatter.
 */
export function parseFrontmatter(text: string): Record<string, string> | null {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  if (!normalized.startsWith("---\n")) return null;
  const bodyLines = normalized.slice(4).split("\n");
  const close = bodyLines.findIndex((l) => /^---[ \t]*$/.test(l));
  if (close < 0) return null;
  const out: Record<string, string> = {};
  const lines = bodyLines.slice(0, close);
  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z][\w-]*):(?:[ \t]+(.*))?$/.exec(lines[i]!);
    if (!kv) continue;
    const key = kv[1]!;
    const value = (kv[2] ?? "").trim();
    const blockHead = /^([>|][+-]?)(?:[ \t]+#.*)?$/.exec(value);
    if (blockHead) {
      const block: string[] = [];
      while (i + 1 < lines.length && (/^\s/.test(lines[i + 1]!) || lines[i + 1] === "")) block.push(lines[++i]!.trim());
      out[key] = blockHead[1]!.startsWith(">") ? block.join(" ").replace(/\s+/g, " ").trim() : block.join("\n").trim();
    } else {
      const more: string[] = [];
      while (i + 1 < lines.length && /^(\s|$|#)/.test(lines[i + 1]!)) {
        const next = lines[++i]!;
        if (!next.startsWith("#")) more.push(next.trim());
      }
      const first = value.startsWith("#") ? "" : value;
      let start = 0;
      if (first === "") while (start < more.length && (!more[start] || more[start]!.startsWith("#"))) start++;
      const rest = more.slice(start).filter(Boolean);
      const nested = first === "" && /^(- |-$|[\w-]+:(\s|$))/.test(rest[0] ?? "");
      out[key] = nested ? "" : scalar(first ? [first, ...rest] : rest);
    }
  }
  return out;
}

function parseFlag(v: string | undefined, fallback: boolean): boolean | undefined {
  if (v === undefined) return fallback;
  const t = v.trim();
  if (/^(true|yes|on)$/i.test(t)) return true;
  if (/^(false|no|off)$/i.test(t)) return false;
  return undefined;
}

/** One SKILL.md as a skill, or why not. */
export function readSkill(dir: string, scope: LoadedSkill["scope"]): { skill?: LoadedSkill; diagnostics: string[] } {
  const file = path.join(dir, "SKILL.md");
  let fm: Record<string, string> | null;
  try {
    fm = parseFrontmatter(decodeText(fs.readFileSync(file)));
  } catch (err) {
    return { diagnostics: [`${file}: cannot read it (${err instanceof Error ? err.message : String(err)})`] };
  }
  if (!fm) return { diagnostics: [`${file}: no frontmatter (--- name, description ---), skipped`] };
  const diagnostics = Object.keys(fm)
    .filter((k) => !KNOWN.has(k))
    .map((k) => `${file}: unknown key "${k}", ignored`);
  const name = (fm.name || path.basename(dir)).trim();
  const description = (fm.description ?? "").trim();
  if (!description) return { diagnostics: [...diagnostics, `${file}: no description, skipped`] };
  if (name.length > 64 || /[\s/\\]/.test(name)) return { diagnostics: [...diagnostics, `${file}: bad name "${name}", skipped`] };
  const disableModel = parseFlag(fm["disable-model-invocation"], false);
  if (disableModel === undefined)
    return { diagnostics: [...diagnostics, `${file}: bad disable-model-invocation "${fm["disable-model-invocation"]}", skipped`] };
  const userInvocable = parseFlag(fm["user-invocable"], true);
  if (userInvocable === undefined) return { diagnostics: [...diagnostics, `${file}: bad user-invocable "${fm["user-invocable"]}", skipped`] };
  if (description.length > 1024) diagnostics.push(`${file}: description over 1,024 characters, cut in the listing`);
  if (fm["allowed-tools"] !== undefined) diagnostics.push(`${file}: allowed-tools is not honoured; approvals work as usual`);
  return {
    skill: {
      name,
      description,
      dir,
      scope,
      modelInvocable: !disableModel,
      userInvocable,
      enabled: true,
    },
    diagnostics,
  };
}

/** Directories holding SKILL.md under `root`: not below one, at most 6 deep, no dot-directories or node_modules. */
function scan(root: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const walk = (dir: string, depth: number) => {
    let real: string;
    try {
      real = fs.realpathSync.native(dir);
    } catch {
      return;
    }
    if (seen.has(real)) return;
    seen.add(real);
    if (fs.existsSync(path.join(dir, "SKILL.md"))) return void found.push(dir);
    if (depth >= MAX_DEPTH) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (e.name.startsWith(".") || e.name === "node_modules") continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory() || (e.isSymbolicLink() && fs.statSync(p, { throwIfNoEntry: false })?.isDirectory())) walk(p, depth + 1);
    }
  };
  walk(root, 0);
  return found;
}

/** `.agents/skills` from `cwd` up to the nearest `.git`; just the cwd's when there is none or it is at or above home. */
function projectRoots(cwd: string, userHome: string): string[] {
  let root: string | undefined;
  for (let dir = cwd; ; ) {
    if (fs.existsSync(path.join(dir, ".git"))) {
      root = dir;
      break;
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  const rel = root === undefined ? "" : path.relative(root, userHome);
  const tooHigh = root !== undefined && (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)));
  const dirs: string[] = [];
  if (root === undefined || tooHigh) dirs.push(cwd);
  else
    for (let dir = cwd; ; dir = path.dirname(dir)) {
      dirs.push(dir);
      if (dir === root) break;
    }
  return dirs.map((d) => path.join(d, ".agents", "skills"));
}

export function loadSkills(o: { cwd: string; home: string; paths?: string[]; userHome?: string }): SkillsResult {
  const userHome = o.userHome ?? os.homedir();
  const expand = (p: string) => path.resolve(o.cwd, p.replace(/^~(?=$|[\\/])/, userHome));
  const roots: { dir: string; scope: LoadedSkill["scope"] }[] = [
    ...projectRoots(path.resolve(o.cwd), userHome).map((dir) => ({ dir, scope: "project" as const })),
    { dir: path.join(o.home, "skills"), scope: "user" },
    { dir: path.join(userHome, ".agents", "skills"), scope: "user" },
    ...(o.paths ?? []).map((p) => ({ dir: expand(p), scope: "path" as const })),
  ];
  const off = readConfig(userConfigFile(o.home)).skills?.disabled ?? [];
  const skills: LoadedSkill[] = [];
  const diagnostics: string[] = [];
  const byName = new Map<string, LoadedSkill>();
  const realDirs = new Set<string>();
  for (const { dir: root, scope } of roots) {
    if (!fs.existsSync(root)) {
      if (scope === "path") diagnostics.push(`skills.paths: there is no ${root}`);
      continue;
    }
    for (const dir of scan(root)) {
      const real = fs.realpathSync.native(dir);
      if (realDirs.has(real)) continue;
      realDirs.add(real);
      const r = readSkill(dir, scope);
      diagnostics.push(...r.diagnostics);
      if (!r.skill) continue;
      const first = byName.get(r.skill.name);
      if (first) {
        diagnostics.push(`${path.join(dir, "SKILL.md")}: "${r.skill.name}" is also in ${first.dir}, which wins`);
        continue;
      }
      byName.set(r.skill.name, r.skill);
      skills.push({ ...r.skill, enabled: !off.includes(r.skill.name) });
    }
  }
  return { skills, diagnostics };
}

/** The skills that a conversation is given: all but those that the user turned off. */
export const enabledSkills = ({ skills }: SkillsResult): LoadedSkill[] => skills.filter((s) => s.enabled);

/** Turn the skill of this name on or off, whoever's it is, in the user's config.json. Throws as saveUserConfig does. */
export function enableSkill(home: string, name: string, enabled: boolean): void {
  saveUserConfig(home, ({ skills = {} }) => {
    if (!isObject(skills)) throw new Error(`"skills" in ${userConfigFile(home)} is not an object; nothing was saved: fix it, then try again`);
    const { disabled, ...rest } = skills;
    const others = Array.isArray(disabled) ? disabled.filter((n) => n !== name) : [];
    const off = enabled ? others : [...others, name];
    const next = { ...rest, ...(off.length ? { disabled: off } : {}) };
    return { skills: Object.keys(next).length ? next : undefined };
  });
}
