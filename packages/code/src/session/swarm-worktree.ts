// A worker's own copy of the repository: a git worktree of the last commit, in pure's own folder. pure makes it, says what is
// in it (worktree-work.ts), and removes it once the project has all of its work; it never merges. The lead does that, with git.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ToolError, emptyUsage } from "@pure-agent/core";
import { gitIn as git } from "../common/git.js";
import { plural } from "../common/plural.js";
import { quotedString } from "../common/quoted.js";
import { repoRoot } from "../common/repo-root.js";
import type { WorkerEnd, WorkerMessage, WorkerProcess } from "./worker.js";
import { allIn, noPrograms, told } from "./worktree-work.js";

/** Where the copies are, and what has to hold in one. */
export interface Worktrees {
  /** The folder that they are made in. */
  folder: string;
  /** What the copy `cwd` has otherwise than the project, so that a worker can't go by it. Asked before each task. */
  check?(cwd: string): string | undefined;
}

/** How pure locks a copy while a worker is at work in it: with its process id, so that the lock of one that was killed is known. */
const LOCK = /^pure (\d+)$/;

/** Whether a process with this id runs. */
function alive(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Whether `dir` lies in a git repository, as far as the folders show. */
export const inGit = (dir: string): boolean => fs.existsSync(path.join(repoRoot(dir), ".git"));

/** The copy that one worker works in. */
export class Worktree {
  /** The last thing that was done with it: one after the other. */
  private busy: Promise<unknown> = Promise.resolve();
  /** It was worked in since this pure began. */
  used = false;
  /** When its last task began, in ms since 1970. */
  private since = 0;
  /** The project has all that was in it. */
  merged = false;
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

  /** The one that a saved worker has. */
  static saved({ worktree, base }: { worktree?: string; base?: string }, project: string, all?: Worktrees): Worktree | undefined {
    return all && worktree ? new Worktree(project, worktree, all, base) : undefined;
  }

  /** It is not one of the folders that this pure makes, or a link is in its place: it is left alone, and no task can begin in it. */
  private get foreign(): boolean {
    const name = path.relative(this.all.folder, this.dir);
    if (!name || name === ".." || name.includes(path.sep) || path.isAbsolute(name)) return true;
    return fs.lstatSync(this.dir, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
  }

  /** Whether it is on disk, and git still has it. A program that is in the folder can keep it there after that. */
  get there(): boolean {
    try {
      const at = /^gitdir: (.+)/.exec(fs.readFileSync(path.join(this.dir, ".git"), "utf8"))?.[1];
      return at !== undefined && fs.existsSync(path.resolve(this.dir, at.trim()));
    } catch {
      return false;
    }
  }

  /** Who has locked it: this pure, another one that runs (its process id), one that was killed, or somebody else. */
  private async lockedBy(): Promise<"me" | "gone" | "other" | number | undefined> {
    const list = await git(this.project, ["worktree", "list", "--porcelain"]);
    // By its name, which has a random part: git may write the path another way.
    const mine = list.split(/\n\n/).find((w) => path.basename(w.split("\n")[0]!) === path.basename(this.dir));
    const lock = /^locked(?: (.*))?$/m.exec(mine ?? "");
    if (!lock) return undefined;
    const pid = Number(LOCK.exec(lock[1] ?? "")?.[1]);
    if (!pid) return "other";
    return pid === process.pid ? "me" : alive(pid) ? pid : "gone";
  }

  /** Take away the lock of a pure that was killed. Returns who has it locked after that. */
  private async freed(): Promise<"me" | "other" | number | undefined> {
    const by = await this.lockedBy();
    if (by !== "gone") return by;
    await git(this.project, ["worktree", "unlock", this.dir]);
    return undefined;
  }

  private next<T>(what: () => Promise<T>): Promise<T> {
    const done = this.busy.then(what, what);
    this.busy = done.catch(() => {});
    return done;
  }

  /** Have it there for a task: made from the last commit when it is not. Locked, so that no other pure removes it meanwhile, or works in it. */
  make(): Promise<void> {
    this.used = true;
    this.since = Date.now();
    this.merged = false;
    return this.next(async () => {
      if (this.foreign) throw new Error(`${this.dir} is not in the folder that this pure has for worktrees, ${this.all.folder}, or is a link`);
      await noPrograms(this.project);
      const by = await this.freed();
      if (typeof by === "number")
        throw new Error(
          `another pure, process ${by}, has a worker at work in it. If that process is none, \`git worktree unlock "${this.dir}"\` frees it`,
        );
      if (this.there) await this.fits();
      else await this.add();
      if (!by) await git(this.project, ["worktree", "lock", "--reason", `pure ${process.pid}`, this.dir]);
    });
  }

  /** The project may have got other settings or hooks since it was made, and the worker may have changed them in it. */
  private async fits(): Promise<void> {
    await noPrograms(this.dir);
    const other = this.all.check?.(this.cwd);
    if (other) throw new Error(`${other} is not the same there as here: commit it, and bring the worktree to a commit that has it`);
  }

  private async add(): Promise<void> {
    if (!this.emptied()) throw new Error(`${this.dir} is no worktree any more and still has files in it: move them away or delete the folder first`);
    const base = await git(this.project, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).catch((err: { code?: unknown }) => {
      throw new Error(err.code === "ENOENT" ? "git was not found" : "the repository has no commit to copy");
    });
    fs.mkdirSync(this.all.folder, { recursive: true, mode: 0o700 });
    try {
      // --force: one that was there before and is gone is still on git's list. With a reflog, which tells of a commit that no branch has.
      await git(this.project, ["-c", "core.logAllRefUpdates=true", "worktree", "add", "--force", "--detach", this.dir, base.trim()]);
      if (!fs.existsSync(this.cwd)) throw new Error("this directory is not in the last commit");
      const other = this.all.check?.(this.cwd);
      if (other) throw new Error(`${other} is not in the last commit as it is here: commit it first`);
    } catch (err) {
      if (this.there) await git(this.project, ["worktree", "remove", "--force", this.dir]).catch(() => {}); // nobody has worked in it
      throw err;
    }
    this.base = base.trim();
  }

  /** The task is over: what is in it now, in the words for the lead. */
  async done(): Promise<string> {
    return this.next(async () => {
      const at = `It worked in its own worktree, ${quotedString(this.dir, 1_000)}`;
      try {
        if ((await this.lockedBy()) === "me") await git(this.project, ["worktree", "unlock", this.dir]);
        return `${at}, ${await told(this.dir, this.project, this.base, this.since)}`;
      } catch (err) {
        return `${at}; git could not say what is in it: ${quotedString((err as Error).message, 300)}.`;
      }
    });
  }

  /**
   * Remove it, unless it has something that the project's last commit lacks: a commit, or a file that is not committed. Files
   * that git ignores go with it. Not one that another pure, or the user, has locked. Returns whether it stays.
   */
  release(): Promise<boolean> {
    return this.next(async () => {
      if (this.foreign) return true;
      if (!this.there) return !this.emptied();
      try {
        const by = await this.freed();
        if ((by && by !== "me") || !(await allIn(this.project, this.dir, this.base))) return true;
        if (by) await git(this.project, ["worktree", "unlock", this.dir]);
        this.merged = await this.remove();
        return !this.merged || !this.emptied();
      } catch {
        return this.there || !this.emptied();
      }
    });
  }

  /** Have git remove it. Git looks once more itself, as something may still write there. Returns whether it had nothing of its own. */
  private async remove(): Promise<boolean> {
    try {
      await git(this.project, ["worktree", "remove", this.dir]);
      return true;
    } catch {
      // Git refuses any that could have a submodule, and a file whose line ends it would change. A submodule that was set up in it
      // has a folder there, and its work is not looked at.
      if (!this.there) return true;
      const own = path.resolve(this.dir, (await git(this.dir, ["rev-parse", "--git-dir"])).trim());
      if (fs.existsSync(path.join(own, "modules")) || !(await allIn(this.project, this.dir, this.base))) return false;
      await git(this.project, ["worktree", "remove", "--force", this.dir]).catch(() => {}); // a program uses a file in it
      return true;
    }
  }

  /** Whether nothing is in the folder, which goes then, unless a program is in it. */
  private emptied(): boolean {
    try {
      if (fs.readdirSync(this.dir).length) return false;
    } catch (err) {
      return (err as NodeJS.ErrnoException).code === "ENOENT";
    }
    try {
      fs.rmdirSync(this.dir);
    } catch {
      // It is empty all the same.
    }
    return true;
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
      return without(early, `its worktree could not be ${tree.there ? "used" : "made"}: ${(err as Error).message}`);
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
  const [kept, merged]: [string[], string[]] = [[], []];
  for (const { name, tree } of workers) if (tree && (await tree.release()) && tree.used) (tree.merged ? merged : kept).push(`${name}: ${tree.dir}`);
  const said = (list: string[], one: string, more: string) =>
    list.length
      ? [`${plural(list.length, "worktree")} of the swarm stay${list.length === 1 ? `s, as ${one}` : `, as ${more}`}: ${list.join(", ")}`]
      : [];
  const lacks = "work that the project's last commit lacks";
  const inUse = "in your last commit, but a link or a program that uses it keeps the folder there";
  const all = [
    ...said(kept, `it has or may have ${lacks}`, `they have or may have ${lacks}`),
    ...said(merged, `its work is ${inUse}`, `their work is ${inUse}`),
  ];
  return all.length ? all.join("\n") : undefined;
}
