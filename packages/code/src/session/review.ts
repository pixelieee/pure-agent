// /review: a fresh read-only sub-agent reviews a diff the command collects itself, and answers with findings.
// The diff comes from git (no shell for the reviewer), the reviewer starts with an empty context (it doesn't
// review its own reasoning), and the findings come back to the conversation as a notice, so the cache holds.
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { toolsByName, type Agent, type JSONSchema } from "@pure-agent/core";

export type ReviewTarget = { kind: "uncommitted" } | { kind: "base"; branch: string } | { kind: "commit"; rev: string };

/** Above this many bytes the diff goes to a file the reviewer reads, and the task carries the summary. */
export const INLINE_LIMIT = 100_000;

/** `/review [--uncommitted | --base <branch> | --commit <rev>] [focus…]`. Throws with a message for the user. */
export function parseReviewArgs(arg: string): { target: ReviewTarget; focus: string } {
  const words = arg.trim().split(/\s+/).filter(Boolean);
  const targets: ReviewTarget[] = [];
  const rest: string[] = [];
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!;
    if (w === "--uncommitted") targets.push({ kind: "uncommitted" });
    else if (w === "--base" || w === "--commit") {
      const v = words[++i];
      if (!v || v.startsWith("-")) throw new Error(`${w} needs a ${w === "--base" ? "branch" : "commit"}`);
      targets.push(w === "--base" ? { kind: "base", branch: v } : { kind: "commit", rev: v });
    } else if (w.startsWith("--") && !rest.length) throw new Error(`unknown option ${w}: use --uncommitted, --base <branch> or --commit <rev>`);
    else rest.push(w);
  }
  if (targets.length > 1) throw new Error("pick one of --uncommitted, --base, --commit");
  return { target: targets[0] ?? { kind: "uncommitted" }, focus: rest.join(" ") };
}

/** What the reviewer is given: a label for the user, the diff text, untracked files, the commit subject. */
export interface CollectedDiff {
  label: string;
  diff: string;
  stat: string;
  untracked: string[];
  subject?: string;
}

/** git with fixed settings, so the user's diff driver, colour or pager don't change the text. */
function git(cwd: string, args: string[]): Promise<string> {
  const fixed = ["--no-pager", "-c", "core.quotepath=off", "-c", "diff.noprefix=false", "-c", "color.ui=false"];
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      [...fixed, ...args],
      { cwd, maxBuffer: 256 * 1024 * 1024, encoding: "utf8", windowsHide: true },
      (err, stdout, stderr) =>
        err ? reject(Object.assign(new Error(String(stderr || err.message).trim()), { code: (err as { code?: unknown }).code })) : resolve(stdout),
    );
    child.stdin?.end();
  });
}

const DIFF = ["diff", "--no-color", "--no-ext-diff"];
const untrackedFiles = async (cwd: string): Promise<string[]> =>
  (await git(cwd, ["ls-files", "--others", "--exclude-standard"])).split("\n").filter(Boolean);

/** Collect the change to review. Throws with a message for the user. */
export async function collectDiff(cwd: string, target: ReviewTarget): Promise<CollectedDiff> {
  try {
    await git(cwd, ["rev-parse", "--git-dir"]);
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") throw new Error("/review needs git, and git was not found");
    throw new Error("/review needs a git repository");
  }
  const hasHead = await git(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).then(
    () => true,
    () => false,
  );
  if (target.kind === "uncommitted") {
    const base = hasHead ? "HEAD" : (await git(cwd, ["hash-object", "-t", "tree", "--stdin"])).trim();
    const [diff, stat, untracked] = await Promise.all([
      git(cwd, [...DIFF, base, "--"]),
      git(cwd, [...DIFF, "--stat", base, "--"]),
      untrackedFiles(cwd),
    ]);
    if (!diff.trim() && !untracked.length)
      throw new Error("Nothing to review: no uncommitted changes. Use /review --base <branch> or --commit <rev>.");
    return { label: "uncommitted changes", diff, stat, untracked };
  }
  if (target.kind === "base") {
    const baseSha = await git(cwd, ["rev-parse", "--verify", "--quiet", `${target.branch}^{commit}`]).then(
      (s) => s.trim(),
      () => {
        throw new Error(`no branch or commit named "${target.branch}"`);
      },
    );
    if (!hasHead) throw new Error(`no merge base with "${target.branch}": repository has no commits yet`);
    const mb = await git(cwd, ["merge-base", "HEAD", baseSha]).then(
      (s) => s.trim(),
      (err) => {
        if ((err as { code?: unknown }).code === 1)
          throw new Error(`no merge base between HEAD and "${target.branch}" (shallow clone or unrelated history)`);
        throw err;
      },
    );
    const [diff, stat, untracked] = await Promise.all([git(cwd, [...DIFF, mb, "--"]), git(cwd, [...DIFF, "--stat", mb, "--"]), untrackedFiles(cwd)]);
    if (!diff.trim() && !untracked.length) throw new Error(`Nothing to review: no changes against ${target.branch}.`);
    return { label: `changes against ${target.branch}`, diff, stat, untracked };
  }
  const sha = await git(cwd, ["rev-parse", "--verify", "--quiet", `${target.rev}^{commit}`]).then(
    (s) => s.trim(),
    () => {
      throw new Error(`no branch or commit named "${target.rev}"`);
    },
  );
  const show = ["show", "--no-color", "--no-ext-diff", "--first-parent"];
  const [diff, stat, subject] = await Promise.all([
    git(cwd, [...show, "--format=", sha, "--"]),
    git(cwd, [...show, "--stat", "--format=", sha, "--"]),
    git(cwd, ["log", "-1", "--format=%s", sha, "--"]),
  ]);
  return { label: `commit ${sha.slice(0, 7)}`, diff, stat, untracked: [], subject: subject.trim() };
}

/** The reviewer's task: what to review, the focus, and the diff (or where to read it when it is large). */
export async function reviewTask(cwd: string, c: CollectedDiff, focus: string): Promise<string> {
  const head = [`Review the ${c.label}${c.subject ? ` ("${c.subject}")` : ""}.`];
  if (focus) head.push(`Also: ${focus}`);
  if (c.untracked.length)
    head.push(`New files not yet in git (read them; they are part of the change):\n${c.untracked.map((f) => `- ${f}`).join("\n")}`);
  if (Buffer.byteLength(c.diff) <= INLINE_LIMIT) return [...head, `<diff>\n${c.diff}</diff>`].join("\n\n");
  // Too large to inline: the full diff goes in the git directory, which the reviewer may read but nothing commits.
  const gitDir = path.resolve(cwd, (await git(cwd, ["rev-parse", "--git-dir"])).trim());
  const file = path.join(gitDir, "pure-review.diff");
  fs.writeFileSync(file, c.diff);
  const rel = path.relative(cwd, file).replaceAll("\\", "/");
  return [
    ...head,
    `The diff is ${Math.round(Buffer.byteLength(c.diff) / 1000)} KB, so it is in ${rel}; read it in parts. Its summary:\n${c.stat}`,
  ].join("\n\n");
}

export const REVIEW_PROMPT = `You are reviewing a code change that another engineer made. The task gives you the change as a diff. Read the changed files in full where the diff alone doesn't show enough; you can read and search but not edit or run anything.

Report a finding only if all of these hold: the change introduced it (not code that was already there); it affects correctness, security, performance or maintainability; it is a single, concrete problem the author would fix if they knew; and you can point to the code it breaks rather than guess. Skip style unless it hides meaning or breaks a rule in the project's instruction files. Report every finding that qualifies, and none if nothing does.

For each finding give a priority: 0 blocks release and doesn't depend on unusual inputs, 1 should be fixed next, 2 should be fixed eventually, 3 is minor. Write a title in the imperative of at most 80 characters. Write one plain paragraph saying why it is a problem and the conditions under which it happens, with no praise and no code longer than three lines. Give the file and the shortest line range (in the new version) that shows it; it must overlap the diff. If a project instruction file supports the finding, cite it as path:line.

Finish with a verdict: "correct" if existing code and tests won't break and there is no blocking bug, otherwise "incorrect", and one to three sentences why. Answer by calling structured_output.`;

export const REVIEW_SCHEMA: JSONSchema = {
  type: "object",
  properties: {
    findings: {
      type: "array",
      items: {
        type: "object",
        properties: {
          priority: { type: "integer", enum: [0, 1, 2, 3] },
          title: { type: "string" },
          body: { type: "string" },
          file: { type: "string", description: "Path relative to the working directory." },
          line: { type: "integer", minimum: 1 },
          end_line: { type: "integer", minimum: 1 },
        },
        required: ["priority", "title", "body", "file", "line"],
        additionalProperties: false,
      },
    },
    verdict: { type: "string", enum: ["correct", "incorrect"] },
    explanation: { type: "string" },
  },
  required: ["findings", "verdict", "explanation"],
  additionalProperties: false,
};

export interface Finding {
  priority: 0 | 1 | 2 | 3;
  title: string;
  body: string;
  file: string;
  line: number;
  end_line?: number;
}
export interface Review {
  findings: Finding[];
  verdict: "correct" | "incorrect";
  explanation: string;
}

/** The reviewer's tools: it reads and searches, and can't write or run anything, so it needs no approvals. */
export const REVIEW_TOOLS = ["read", "ls", "glob", "grep"] as const;

/** A fresh reviewer from the session's agent: same model, system prompt and instruction files; read-only tools. */
export function reviewer(parent: Agent): Agent {
  return parent.fork({
    name: "review",
    tools: REVIEW_TOOLS.map((n) => toolsByName[n]!),
    appendSystem: REVIEW_PROMPT,
    output: { schema: REVIEW_SCHEMA },
    canUseTool: undefined,
    hooks: undefined,
    deferred: undefined,
  });
}

/** The review as text, for the user and for the conversation: verdict, explanation, findings by priority. */
export function renderReview(label: string, r: Review): string {
  const sorted = [...r.findings].sort((a, b) => a.priority - b.priority || a.file.localeCompare(b.file) || a.line - b.line);
  const count = sorted.length ? `${sorted.length} finding${sorted.length === 1 ? "" : "s"}` : "no findings";
  const lines = [`Review of ${label} · ${r.verdict} · ${count}`, r.explanation.trim()];
  for (const f of sorted) {
    const where = `${f.file}:${f.line}${f.end_line && f.end_line > f.line ? `-${f.end_line}` : ""}`;
    lines.push(
      "",
      `[P${f.priority}] ${f.title.trim()} — ${where}`,
      ...f.body
        .trim()
        .split("\n")
        .map((l) => `  ${l}`),
    );
  }
  return lines.join("\n");
}
