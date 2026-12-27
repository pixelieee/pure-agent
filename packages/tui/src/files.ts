// The files an `@` mention can name: everything under the working directory that git would track
// (`git ls-files`, which applies every .gitignore, .git/info/exclude and the global excludes), or,
// outside a git work tree, a walk that skips .git, node_modules and what the root .gitignore names.
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { gitignore } from "./ignore-rules.js";

/** After this many ms of comparing names, others get their turn: keys are still read while a large directory is walked. */
const BUSY_MS = 50;
/** Git gets this long for the list, in ms. */
const GIT_MS = 10_000;

export interface RepoFilesOptions {
  /** The git program, as an absolute path. Without it the directory is walked, as outside a git work tree. */
  git?: string;
  /** At most this many paths. Default 20,000. */
  max?: number;
  /** The walk ends after this many ms, with the paths it has by then. Default 10,000, as git has. */
  maxMs?: number;
}

/** Paths relative to `root`, with `/` separators. */
export async function repoFiles(root: string, { git, max = 20000, maxMs = GIT_MS }: RepoFilesOptions = {}): Promise<string[]> {
  const listed = git ? await gitFiles(git, root).catch(() => null) : null;
  return listed ? listed.slice(0, max) : walk(root, max, maxMs);
}

function gitFiles(git: string, root: string): Promise<string[]> {
  // Only git itself runs for a list of names: no file monitor that the repository sets up, and no fetching in a partial clone.
  const args = ["-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"];
  const env = { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none" }; // the second for a git before 2.45
  return new Promise((resolve, reject) =>
    execFile(git, args, { cwd: root, env, maxBuffer: 64 << 20, windowsHide: true, timeout: GIT_MS }, (err, out) =>
      err ? reject(err) : resolve([...new Set(out.split("\0").filter(Boolean))]),
    ),
  );
}

async function walk(root: string, max: number, maxMs: number): Promise<string[]> {
  const end = performance.now() + maxMs;
  const ignored = gitignore(await readFile(join(root, ".gitignore"), "utf8").catch(() => ""));
  const out: string[] = [];
  const queue = [""];
  let since = performance.now();
  while (queue.length && out.length < max && performance.now() < end) {
    const dir = queue.shift()!;
    const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => []);
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      if (performance.now() - since > BUSY_MS) {
        await nextTurn();
        since = performance.now();
        if (since >= end) break;
      }
      const path = dir ? `${dir}/${e.name}` : e.name;
      if (e.name === ".git" || e.name === "node_modules" || ignored(path, e.isDirectory())) continue;
      if (e.isDirectory()) queue.push(path);
      else if (e.isFile() && out.push(path) >= max) break;
    }
  }
  return out;
}
