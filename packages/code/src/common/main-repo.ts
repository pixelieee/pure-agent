// Which folder stands for a project, so that all worktrees of a repository are one project.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readText } from "./read-text.js";
import { inside, repoRoot } from "./repo-root.js";

/** Far more than git writes into a file that names one path. */
const MAX_BYTES = 16 * 1024;

const real = (p: string): string => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};

/** The path in one of git's one-line files, from the file's folder on; undefined when there is none. */
function pathIn(file: string, prefix = ""): string | undefined {
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > MAX_BYTES) return undefined;
  const text = readText(file).trim();
  return text.startsWith(prefix) ? named(file, text.slice(prefix.length).trim()) : undefined;
}

/** What `target`, written in `file`, names; undefined for nothing. */
function named(file: string, target: string): string | undefined {
  if (!target) return undefined;
  const at = path.resolve(path.dirname(file), target);
  // A folder that somebody sent must not make Windows sign in to a computer of its choosing.
  const foreign = /^[\\/]{2}/.test(at) && path.parse(at).root.toLowerCase() !== path.parse(path.resolve(file)).root.toLowerCase();
  return foreign ? undefined : at;
}

/** The main folder of the repository that `root` is a linked worktree of; undefined when it is none. */
function mainOf(root: string): string | undefined {
  const link = path.join(root, ".git");
  const own = pathIn(link, "gitdir:"); // <main>/.git/worktrees/<name>
  if (!own || path.basename(path.dirname(own)) !== "worktrees") return undefined;
  // The repository has to know the worktree too: a folder can't pass for part of a project by its own word.
  const back = pathIn(path.join(own, "gitdir"));
  if (!back || real(back) !== real(link)) return undefined;
  const git = path.dirname(path.dirname(own));
  if (path.basename(git) === ".git") return path.dirname(git);
  return workFolder(git) ?? git; // a bare repository is its own folder
}

/** The folder that a submodule is checked out in, by the settings in its git folder; undefined when `git` is not a submodule's. */
function workFolder(git: string): string | undefined {
  const config = path.join(git, "config");
  const stat = fs.statSync(config, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.size > MAX_BYTES) return undefined;
  // Line by line: one pattern for all of it could take hours on a file that was made for that.
  const lines = readText(config)
    .split("\n")
    .map((line) => ({ name: line.split("=", 1)[0]!.trim().toLowerCase(), value: line.slice(line.indexOf("=") + 1).trim() }));
  const value = lines.find(({ name }) => name === "worktree")?.value ?? "";
  const at = named(config, value.replace(/^"([^"]*)"$/, "$1"));
  const back = at && pathIn(path.join(at, ".git"), "gitdir:");
  return back && real(back) === real(git) ? at : undefined;
}

/**
 * The folder that stands for the project of `dir`: the root of its repository, for a linked worktree the main one's. Outside
 * a repository, or in one that holds the home directory, `dir` itself. Links are followed; never throws.
 */
export function mainRepo(dir: string, home = os.homedir()): string {
  const start = real(dir);
  const root = repoRoot(start);
  if (inside(root, real(home))) return start;
  try {
    return real(mainOf(root) ?? root);
  } catch {
    return root; // git's files can't be read
  }
}
