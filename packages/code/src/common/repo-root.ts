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

/** Whether `target` is `root` or lies in it, by the paths alone. */
export const inside = (root: string, target: string): boolean => {
  const rel = path.relative(root, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
};

/**
 * Whether a path that a project's file in `dir` names lies in its repository, by its text alone: nothing at the path is
 * looked at. A repository that holds the home directory counts only from `dir` on.
 */
export function inRepo(dir: string, target: string, home = os.homedir()): boolean {
  if (/^~|^[\\/]{2}/.test(target)) return false;
  const root = repoRoot(dir);
  return inside(inside(root, home) ? path.resolve(dir) : root, path.resolve(dir, target));
}
