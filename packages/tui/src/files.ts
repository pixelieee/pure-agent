// The files an `@` mention can name: everything under the working directory that git would track
// (`git ls-files`, which applies every .gitignore, .git/info/exclude and the global excludes), or,
// outside a git work tree, a walk that skips .git, node_modules and what the root .gitignore names.
import { execFile } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export interface RepoFilesOptions {
  /** The git program, as an absolute path. Without it the directory is walked, as outside a git work tree. */
  git?: string;
  /** At most this many paths. Default 20,000. */
  max?: number;
}

/** Paths relative to `root`, with `/` separators. */
export async function repoFiles(root: string, { git, max = 20000 }: RepoFilesOptions = {}): Promise<string[]> {
  const listed = git ? await gitFiles(git, root).catch(() => null) : null;
  return listed ? listed.slice(0, max) : walk(root, max);
}

function gitFiles(git: string, root: string): Promise<string[]> {
  // Only git itself runs for a list of names: no file monitor that the repository sets up, and no fetching in a partial clone.
  const args = ["-c", "core.fsmonitor=false", "ls-files", "-z", "--cached", "--others", "--exclude-standard"];
  const env = { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none" }; // the second for a git before 2.45
  return new Promise((resolve, reject) =>
    execFile(git, args, { cwd: root, env, maxBuffer: 64 << 20, windowsHide: true, timeout: 10_000 }, (err, out) =>
      err ? reject(err) : resolve([...new Set(out.split("\0").filter(Boolean))]),
    ),
  );
}

async function walk(root: string, max: number): Promise<string[]> {
  const ignored = gitignore(await readFile(join(root, ".gitignore"), "utf8").catch(() => ""));
  const out: string[] = [];
  const queue = [""];
  while (queue.length && out.length < max) {
    const dir = queue.shift()!;
    const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => []);
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const path = dir ? `${dir}/${e.name}` : e.name;
      if (e.name === ".git" || e.name === "node_modules" || ignored(path, e.isDirectory())) continue;
      if (e.isDirectory()) queue.push(path);
      else if (e.isFile() && out.push(path) >= max) break;
    }
  }
  return out;
}

/** A matcher for the common .gitignore forms: globs, `**`, a leading or inner `/`, a trailing `/`, `!`. */
export function gitignore(text: string): (path: string, dir: boolean) => boolean {
  const rules = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"))
    .map((line) => {
      let p = line;
      const negate = p.startsWith("!");
      if (negate) p = p.slice(1);
      const dirOnly = p.endsWith("/");
      if (dirOnly) p = p.slice(0, -1);
      const anchored = p.includes("/");
      p = p.replace(/^\//, "");
      const body = p
        .replace(/[.+^${}()|[\]\\]/g, "\\$&")
        .replace(/\*\*\//g, "\0")
        .replace(/\*\*/g, "\x01")
        .replace(/\*/g, "[^/]*")
        .replace(/\?/g, "[^/]")
        .replace(/\0/g, "(?:.*/)?")
        .replace(/\x01/g, ".*");
      return { negate, dirOnly, re: new RegExp(`^${anchored ? "" : "(?:.*/)?"}${body}$`) };
    });
  return (path, dir) => {
    let out = false;
    for (const r of rules) if ((dir || !r.dirOnly) && r.re.test(path)) out = !r.negate;
    return out;
  };
}
