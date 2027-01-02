// What a worker's worktree has that the project lacks, as git tells it: read after each task, and before the worktree is removed.
// In doubt something counts as work.
import fs from "node:fs";
import path from "node:path";
import { gitIn } from "../common/git.js";
import { plural } from "../common/plural.js";
import { quotedString } from "../common/quoted.js";

/** The commit as it is named to the lead. */
export const short = (commit: string): string => commit.slice(0, 12);

const lines = (text: string): string[] => text.split("\n").filter(Boolean);
const head = async (dir: string): Promise<string> => (await gitIn(dir, ["rev-parse", "HEAD"])).trim();

/** Settings that name a program which git runs on its own, and those that hold only in some folders and so may name one there. */
const PROGRAMS =
  "^(filter\\..*\\.(clean|smudge|process)|hook\\..*|includeif\\..*|lfs\\.(customtransfer\\..*|extension\\..*|standalonetransferagent))$";

/** Throws when git could run a program in `dir` that the repository's own settings name. The user's own are fine: Git LFS is one. */
export async function noPrograms(dir: string): Promise<void> {
  const named = await gitIn(dir, ["config", "--show-scope", "--includes", "--name-only", "--get-regexp", PROGRAMS]).catch(
    (err: { code?: unknown }) => {
      if (err.code === 1) return ""; // there is none
      throw err;
    },
  );
  const own = /^(?:local|worktree)\s+(.*)/m.exec(named)?.[1];
  if (own !== undefined) throw new Error(`the repository's own git settings have ${quotedString(own, 200)}, and pure runs no program that they name`);
}

/** So many changed files are compared with what git would write. */
const MAX_COMPARED = 20;

/** The paths that are not committed, and those that git ignores. */
async function paths(dir: string): Promise<{ open: number; ignored: number }> {
  const status = await gitIn(dir, ["status", "--porcelain", "-z", "--untracked-files=normal", "--ignored", "--ignore-submodules=none"]);
  const entries = status.split("\0");
  let [open, ignored] = [0, 0];
  const written: string[] = [];
  for (let i = 0; i < entries.length; i++) {
    const [kind, file] = [entries[i]!.slice(0, 2), entries[i]!.slice(3)];
    if (!file) continue;
    if (/[RC]/.test(kind)) i++; // the name it had
    if (kind === "!!") ignored++;
    else if (kind === " M") written.push(file);
    else open++;
  }
  // One git process each: where there are many, they count as changed.
  const same = written.length > MAX_COMPARED ? [] : (await Promise.all(written.map((file) => asCheckedOut(dir, file)))).filter(Boolean);
  return { open: open + written.length - same.length, ignored };
}

/** Whether a file is as git wrote it: one whose line ends .gitattributes changes counts as changed from the start. */
async function asCheckedOut(dir: string, file: string): Promise<boolean> {
  try {
    return (await gitIn(dir, ["cat-file", "--filters", `HEAD:${file}`], "latin1")) === fs.readFileSync(path.join(dir, file), "latin1");
  } catch {
    return false; // a submodule, or a link
  }
}

/** The commits that the worktree's HEAD was moved away from, and that no branch or tag has. An amended or rebased one went on in another. */
async function leftBehind(dir: string, project: string): Promise<string[]> {
  const moves = lines(await gitIn(dir, ["log", "-g", "--format=%H %gs", "HEAD"])).map((l) => [
    l.slice(0, l.indexOf(" ")),
    l.slice(l.indexOf(" ") + 1),
  ]);
  const tips = moves.flatMap(([, how], i) => (moves[i + 1] && /^(?:reset|checkout|$)/.test(how!) ? [moves[i + 1]![0]!] : []));
  if (!tips.length) return [];
  return lines(await gitIn(dir, ["rev-list", ...new Set(tips), "--not", "HEAD", await head(project), "--branches", "--tags", "--remotes"]));
}

/** The changes of commits to the letter, without where in the files they are. */
async function patches(dir: string, commits: string[]): Promise<string[]> {
  if (!commits.length) return [];
  const text = await gitIn(dir, ["show", "--format=%x00", "--no-ext-diff", "--no-textconv", "--binary", ...commits]);
  const plain = text.replace(/^index .*\n/gm, "").replace(/^@@ .*/gm, "@@");
  return plain
    .split("\0")
    .slice(1)
    .map((p) => p.trim());
}

/** Whether the project's last commit has all that led to `commit`: the commits themselves, or the same changes picked one by one. */
async function has(project: string, commit: string): Promise<boolean> {
  const marked = async (side: string) => lines(await gitIn(project, ["rev-list", "--cherry-mark", side, `HEAD...${commit}`]));
  const own = await marked("--right-only");
  if (!own.length) return true;
  if (own.some((c) => !c.startsWith("="))) return false;
  // For git they are the same also when only white space differs.
  const same = (await marked("--left-only")).filter((c) => c.startsWith("="));
  const [mine, theirs] = await Promise.all(
    [own, same].map((list) =>
      patches(
        project,
        list.map((c) => c.slice(1)),
      ),
    ),
  );
  return mine!.every((p) => theirs!.includes(p));
}

/** What is in the worktree after a task that began at `since` (ms), in the words for the lead. `base`: the commit it was made from. */
export async function told(dir: string, project: string, base: string | undefined, since: number): Promise<string> {
  await noPrograms(dir);
  const from = base ?? (await head(project));
  const [at, made, left, { open, ignored }, stashes] = await Promise.all([
    head(dir),
    gitIn(dir, ["rev-list", "--count", `${from}..HEAD`]).then(Number),
    leftBehind(dir, project),
    paths(dir),
    gitIn(project, ["stash", "list", "--format=%ct %gs"]),
  ]);
  // All worktrees share the stash: which of them an entry is from, git does not say.
  const stashed = lines(stashes).filter((l) => l.includes("(no branch)") && Number.parseInt(l, 10) >= Math.floor(since / 1000)).length;
  const has = [
    ...(made ? [`${plural(made, "commit")} ${base ? "since" : "that your last commit lacks"}, the last ${short(at)}`] : []),
    ...(left.length ? [`${plural(left.length, "commit")} that its HEAD was moved away from, the last ${short(left[0]!)}`] : []),
    ...(open ? [`${plural(open, "path")} not committed`] : []),
  ];
  const ignores = ignored ? `${plural(ignored, "path")} that git ignores` : "";
  const origin = base ? `made from commit ${short(base)}` : "made from a commit that is not known any more";
  const stash = stashed
    ? ` Meanwhile the repository got ${stashed === 1 ? "a stash entry" : `${stashed} stash entries`} made on no branch: git does not say by which worker.`
    : "";
  if (!has.length) return `${origin}; nothing is changed there${ignores && `, besides ${ignores}`}.${stash}`;
  return `${origin}; it has ${[...has, ...(ignores ? [ignores] : [])].join(", and ")}. None of it is in your directory until you merge it.${stash}`;
}

/** Whether the project's last commit has all that is in the worktree, apart from files that git ignores. */
export async function allIn(project: string, dir: string, base?: string): Promise<boolean> {
  await noPrograms(dir);
  const at = await head(dir);
  if (at !== base && !(await has(project, at))) return false;
  for (const commit of await leftBehind(dir, project)) if (!(await has(project, commit))) return false;
  return !(await paths(dir)).open;
}
