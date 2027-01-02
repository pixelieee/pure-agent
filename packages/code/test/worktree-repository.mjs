// Small git repositories and worktrees for the tests of a worker's own worktree. Real git, in temporary folders.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Worktree } from "../dist/session/swarm-worktree.js";
import { tmp } from "./cli-harness.mjs";

export const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
export const commit = (cwd, message) => (git(cwd, "add", "-A"), git(cwd, "commit", "-q", "-m", message));

/** One with a commit, made once: the many tests copy it, as each start of git takes its time on Windows. */
let first;
function committed() {
  const cwd = tmp();
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "core.autocrlf", "false");
  fs.mkdirSync(path.join(cwd, "sub"));
  write(cwd, path.join("sub", "a.txt"), "one\n");
  write(cwd, ".gitignore", "built\n");
  commit(cwd, "first");
  return cwd;
}

/** A repository with one commit, a change that is not committed, and a file that git ignores. */
export function repository() {
  const cwd = fs.realpathSync.native(tmp());
  fs.cpSync((first ??= committed()), cwd, { recursive: true });
  write(cwd, path.join("sub", "a.txt"), "not committed\n");
  write(cwd, "built");
  return cwd;
}

/** A worktree by itself, made and with `work` done in it. */
export async function treeOf(cwd, work = () => {}) {
  const tree = Worktree.for("a", cwd, { folder: path.join(tmp(), "worktrees") });
  await tree.make();
  await work(tree.dir);
  return tree;
}
export const write = (dir, name, text = "x") => fs.writeFileSync(path.join(dir, name), text);
