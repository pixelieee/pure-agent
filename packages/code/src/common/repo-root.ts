// Where a repository begins, and what lies in it.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** The directory holding .git above `dir`, or `dir` itself when there is none. */
export function repoRoot(dir: string): string {
  for (let d = path.resolve(dir); ; ) {
    if (fs.existsSync(path.join(d, ".git"))) return d;
    const up = path.dirname(d);
    if (up === d) return path.resolve(dir);
    d = up;
  }
}

/** Whether the full path `target` is `root` or lies in it, by its text. */
export const inside = (root: string, target: string): boolean => {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/** The repository around `dir`, but `dir` alone when the repository holds the home directory. */
export function projectRoot(dir: string, home = os.homedir()): string {
  const root = repoRoot(dir);
  return inside(root, home) ? path.resolve(dir) : root;
}

/**
 * Whether a path that a project's file in `dir` names lies in its repository, by its text alone: nothing at the path is
 * looked at. A repository that holds the home directory counts only from `dir` on.
 */
export function inRepo(dir: string, target: string, home = os.homedir()): boolean {
  if (/^~|^[\\/]{2}/.test(target)) return false;
  return inside(projectRoot(dir, home), path.resolve(dir, target));
}
