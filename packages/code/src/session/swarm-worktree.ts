// A worker's own copy of the repository: a git worktree of the last commit, in pure's own folder. pure makes it, says what is
// in it, and removes it once the project has all of its work; it never merges. The lead does that, with git.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ToolError, emptyUsage } from "@pure-agent/core";
import { git } from "../common/git.js";
import { plural } from "../common/plural.js";
import { quotedString } from "../common/quoted.js";
import { inside, repoRoot } from "../common/repo-root.js";
import type { WorkerEnd, WorkerMessage, WorkerProcess } from "./worker.js";

/** Where the copies are, and what has to hold in one. */
export interface Worktrees {
  /** The folder that they are made in. */
  folder: string;
  /** Throws when a worker can't go by the copy `cwd` as it does by the project. Asked once, when it is made. */
  check?(cwd: string): void;
}

/** The commit that a copy was made from, and the one it is at. */
const short = (commit: string): string => commit.slice(0, 12);

/** Whether `dir` lies in a git repository, as far as the folders show. */
export const inGit = (dir: string): boolean => fs.existsSync(path.join(repoRoot(dir), ".git"));

/** The copy that one worker works in. */
export class Worktree {
  /** The last thing that was done with it: one after the other. */
  private busy: Promise<unknown> = Promise.resolve();
  /** It was worked in since this pure began. */
  used = false;
  /** The worker's directory in it: where the project's own is in the repository. */
  readonly cwd: string;

  /** `project`: the directory of the session. `dir`: where the copy is or will be. `base`: the commit that it was made from. */
  constructor(
    private readonly project: string,
    readonly dir: string,
    private readonly all: Worktrees,
    public base?: string,
  ) {
    this.cwd = path.join(dir, path.relative(repoRoot(project), path.resolve(project)));
  }

  /** One for the worker `name`. Nothing is made yet. Throws outside of a git repository. */
  static for(name: string, project: string, all: Worktrees): Worktree {
    if (!inGit(project)) throw new ToolError("A worktree needs a git repository, and this directory is in none. Start the worker without one.");
    const from = path
      .basename(repoRoot(project))
      .replace(/[^\w.-]+/g, "-")
      .slice(0, 40);
    return new Worktree(project, path.join(all.folder, `${from}-${name}-${randomBytes(3).toString("hex")}`), all);
  }

  /** The one that a saved worker has; undefined when that is not one of pure's. */
  static saved({ worktree, base }: { worktree?: string; base?: string }, project: string, all?: Worktrees): Worktree | undefined {
    return all && worktree && inside(all.folder, worktree) ? new Worktree(project, worktree, all, base) : undefined;
  }

  /** Whether it is on disk. */
  get there(): boolean {
    return fs.existsSync(this.dir);
  }

  private next<T>(what: () => Promise<T>): Promise<T> {
    const done = this.busy.then(what, what);
    this.busy = done.catch(() => {});
    return done;
  }

  /** Have it there for a task: made from the last commit when it is not. Locked, so that no other pure removes it meanwhile. */
  make(): Promise<void> {
    this.used = true;
    return this.next(async () => {
      if (!this.there) await this.add();
      await git(this.project, ["worktree", "lock", this.dir]).catch(() => {}); // it is, after a pure that was killed
    });
  }

  private async add(): Promise<void> {
    const base = await git(this.project, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch((err: { code?: unknown }) => {
      throw new Error(err.code === "ENOENT" ? "git was not found" : "the repository has no commit to copy");
    });
    // git would run these to write the files. The user's own are fine: Git LFS is one.
    const filters = await git(this.project, ["config", "--show-scope", "--includes", "--get-regexp", "^filter\\..*\\.(clean|smudge|process)$"]).catch(
      () => "",
    );
    if (/^(?:local|worktree)\s/m.test(filters)) throw new Error("the repository's own git settings have a filter program, which pure does not run");
    fs.mkdirSync(this.all.folder, { recursive: true, mode: 0o700 });
    try {
      // --force: one that was there before and is gone is still on git's list.
      await git(this.project, ["worktree", "add", "--force", "--detach", this.dir, base.trim()]);
      if (!fs.existsSync(this.cwd)) throw new Error("this directory is not in the last commit");
      this.all.check?.(this.cwd);
    } catch (err) {
      await git(this.project, ["worktree", "remove", "--force", this.dir]).catch(() => {}); // nobody has worked in it
      throw err;
    }
    this.base = base.trim();
  }

  /** The task is over: what is in it now, in the words for the lead. */
  async done(): Promise<string> {
    return this.next(async () => {
      await git(this.project, ["worktree", "unlock", this.dir]).catch(() => {});
      const at = `It worked in its own worktree, ${quotedString(this.dir, 1_000)}`;
      try {
        const [head, commits, status] = await Promise.all([
          git(this.dir, ["rev-parse", "HEAD"]),
          this.base ? git(this.dir, ["rev-list", "--count", `${this.base}..HEAD`]) : "0",
          git(this.dir, ["status", "--porcelain"]),
        ]);
        const made = Number(commits);
        const open = status.split("\n").filter(Boolean).length;
        const from = this.base ? `, made from commit ${short(this.base)}` : "";
        if (!made && !open) return `${at}${from}; nothing is changed there.`;
        const has = [
          ...(made ? [`${plural(made, "commit")} since, the last ${short(head)}`] : []),
          ...(open ? [`${plural(open, "path")} not committed`] : []),
        ];
        return `${at}${from}; it has ${has.join(", and ")}. None of it is in your directory until you merge it.`;
      } catch (err) {
        return `${at}; git could not say what is in it: ${quotedString((err as Error).message, 300)}.`;
      }
    });
  }

  /**
   * Remove it, unless it has something that the project's last commit lacks: a commit, or a file that is not committed. Files
   * that git ignores go with it. Returns whether it stays.
   */
  release(): Promise<boolean> {
    return this.next(async () => {
      if (!this.there) return false;
      try {
        const head = (await git(this.dir, ["rev-parse", "HEAD"])).trim();
        // Those that were picked one by one are in the project under another id.
        const own = head === this.base ? "0" : await git(this.project, ["rev-list", "--count", "--cherry-pick", "--right-only", `HEAD...${head}`]);
        if (Number(own)) return true;
        await git(this.project, ["worktree", "remove", this.dir]); // refuses when a file is not committed, or it is locked
        return false;
      } catch {
        return true;
      }
    });
  }
}

/** How a task ended that had no process. */
const without = (unread: WorkerMessage[], error?: string): WorkerEnd => ({
  stop: error === undefined ? "interrupted" : "error",
  text: "",
  turns: 0,
  usage: emptyUsage(),
  origin: {},
  ...(error === undefined ? {} : { error }),
  unread,
  refused: [],
  taskRefused: false,
  started: false,
  heardLead: false,
});

/** A worker's process in its worktree, which is made first: `start` runs then. What is sent before that waits. */
export function startIn(tree: Worktree, start: () => WorkerProcess): WorkerProcess {
  const early: WorkerMessage[] = [];
  let process: WorkerProcess | undefined;
  let stop = () => {};
  const stopped = new Promise<"stopped">((resolve) => (stop = () => resolve("stopped")));
  const run = async (): Promise<WorkerEnd> => {
    try {
      // One that is stopped meanwhile need not wait for git.
      if ((await Promise.race([tree.make(), stopped])) === "stopped") {
        void tree.done();
        return without(early);
      }
      process = start();
    } catch (err) {
      return without(early, `its worktree could not be made: ${(err as Error).message}`);
    }
    for (const message of early) process.steer(message);
    const end = await process.ended;
    return { ...end, worktree: await tree.done() };
  };
  return {
    ended: run(),
    steer: (message) => (process ? process.steer(message) : void early.push(message)),
    approve: (...answer) => process?.approve(...answer),
    stop: () => (process ? process.stop() : stop()),
  };
}

/**
 * Ends with the swarm: the copies that have nothing of their own are removed. Returns what the user is told of the others, but
 * not again of one that stays from an earlier time.
 */
export async function releaseAll(workers: Iterable<{ name: string; tree?: Worktree }>): Promise<string | undefined> {
  const kept: string[] = [];
  for (const { name, tree } of workers) if (tree && (await tree.release()) && tree.used) kept.push(`${name}: ${tree.dir}`);
  if (!kept.length) return undefined;
  return `${plural(kept.length, "worktree")} of the swarm ${kept.length === 1 ? "has" : "have"} work that the project's last commit does not, and stay${kept.length === 1 ? "s" : ""}: ${kept.join(", ")}`;
}
