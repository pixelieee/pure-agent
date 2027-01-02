// What is left in a worker's worktree, and when the worktree may go. Real git, in temporary repositories.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { byFolder } from "../dist/common/git.js";
import { releaseAll } from "../dist/session/swarm-worktree.js";
import { noPrograms } from "../dist/session/worktree-work.js";
import { tmp } from "./cli-harness.mjs";
import { commit, git, repository, treeOf, write } from "./worktree-repository.mjs";

test("new files keep a worktree also when the user's git does not list them", async () => {
  const cwd = repository();
  git(cwd, "config", "status.showUntrackedFiles", "no");
  const tree = await treeOf(cwd, (dir) => write(dir, "new.txt"));
  assert.match(await tree.done(), /it has 1 path not committed\./);
  assert.equal(await tree.release(), true);
  assert.ok(fs.existsSync(path.join(tree.dir, "new.txt")));
});

test("git goes by the worktree also when the environment names another repository", async (t) => {
  const cwd = repository();
  const tree = await treeOf(cwd, (dir) => (write(dir, "a.txt"), commit(dir, "work")));
  t.after(() => delete process.env.GIT_DIR);
  process.env.GIT_DIR = path.join(cwd, ".git");
  assert.match(await tree.done(), /it has 1 commit since/);
  assert.equal(await tree.release(), true);
  // Nor does the worker's own git.
  assert.equal(byFolder({ GIT_DIR: "x", GIT_WORK_TREE: "x", PATH: "p" }).GIT_DIR, undefined);
  assert.deepEqual(byFolder({ git_dir: "x", GIT_INDEX_FILE: "x", GIT_EDITOR: "e" }), { GIT_EDITOR: "e" });
});

test("git reads the repository's settings, and writes its history in its own words, whatever the environment says", async (t) => {
  const cwd = repository();
  const env = { GIT_CONFIG: path.join(tmp(), "empty"), GIT_REFLOG_ACTION: "x" };
  fs.writeFileSync(env.GIT_CONFIG, "");
  t.after(() => Object.keys(env).forEach((name) => delete process.env[name]));
  Object.assign(process.env, env);
  assert.deepEqual(byFolder(env), {});
  const tree = await treeOf(cwd);
  await tree.done();
  git(cwd, "config", "--file", path.join(cwd, ".git", "config"), "filter.x.clean", "node x.js");
  await assert.rejects(noPrograms(cwd), /the repository's own git settings have "filter\.x\.clean"/);
});

test("a commit that a rebase left out keeps the worktree; commits that were made into one do not", async () => {
  const cwd = repository();
  git(cwd, "checkout", "-q", "--", ".");
  const three = (dir) => ["a", "b", "c"].forEach((name) => (write(dir, `${name}.txt`), commit(dir, name)));
  const merge = (tree) => git(cwd, "merge", "-q", "--no-edit", git(tree.dir, "rev-parse", "HEAD"));
  const dropped = await treeOf(cwd, (dir) => (three(dir), git(dir, "rebase", "-q", "--onto", "HEAD~2", "HEAD~1")));
  assert.match(await dropped.done(), /it has 2 commits since, .* and 1 commit that its HEAD was moved away from, the last/);
  merge(dropped);
  assert.equal(await dropped.release(), true);
  const moved = await treeOf(cwd, (dir) => {
    write(dir, "d.txt");
    commit(dir, "d");
    write(cwd, "other.txt");
    commit(cwd, "the project went on");
    git(dir, "rebase", "-q", git(cwd, "rev-parse", "HEAD"));
  });
  assert.doesNotMatch(await moved.done(), /moved away/);
  merge(moved);
  assert.equal(await moved.release(), false, "a rebase that kept all");
  const one = await treeOf(cwd, (dir) => {
    for (const name of ["e", "f"]) write(dir, name), commit(dir, name);
    git(dir, "reset", "-q", "--soft", "HEAD~2");
    commit(dir, "both");
  });
  assert.match(await one.done(), /it has 1 commit since, the last [0-9a-f]{12}\. None/);
  merge(one);
  assert.equal(await one.release(), false);
});

test("so does one that the rebase of a pull left out", async () => {
  const cwd = repository();
  const tree = await treeOf(cwd, (dir) => {
    for (const name of ["a", "b"]) write(dir, `${name}.txt`), commit(dir, name);
    // The first line of the plan, the commit "a", is taken out. Git's history then begins with all that was typed, colons too.
    git(dir, "-c", "sequence.editor=sed -i 1d", "pull", "-q", "--rebase=interactive", cwd, "main:refs/remotes/from/main");
  });
  assert.match(git(tree.dir, "log", "-g", "--format=%gs"), /^pull .*main:refs.* \(start\): checkout /m);
  assert.match(await tree.done(), /it has 1 commit since, .* and 1 commit that its HEAD was moved away from, the last/);
  git(cwd, "checkout", "-q", "--", ".");
  git(cwd, "merge", "-q", "--no-edit", git(tree.dir, "rev-parse", "HEAD"));
  assert.equal(await tree.release(), true);
});

test("a changed mode is a change", async () => {
  const cwd = repository();
  git(cwd, "config", "core.fileMode", "true");
  write(cwd, "run.sh");
  git(cwd, "add", "run.sh");
  git(cwd, "update-index", "--chmod=+x", "run.sh");
  git(cwd, "commit", "-q", "-m", "a script");
  // On Windows no file has this mode, so that it is changed from the start.
  const tree = await treeOf(cwd, (dir) => fs.chmodSync(path.join(dir, "run.sh"), 0o644));
  assert.match(await tree.done(), /it has 1 path not committed/);
  assert.equal(await tree.release(), true);
});

test("the branch that the worker is on is told, with what was stashed there", async () => {
  const cwd = repository();
  const tree = await treeOf(cwd, (dir) => {
    git(dir, "checkout", "-q", "-b", "mine");
    write(path.join(dir, "sub"), "a.txt", "two\n");
    git(dir, "stash", "-q");
  });
  assert.match(await tree.done(), /, on the branch "mine"; nothing is changed there\. .* a stash entry made on no branch or on that one: git/);
});

test("what is written while the worktree is being removed stays, and so does what is in a submodule's folder", async () => {
  const cwd = repository();
  git(cwd, "checkout", "-q", "--", ".");
  git(cwd, "update-index", "--add", "--cacheinfo", `160000,${git(cwd, "rev-parse", "HEAD")},module`);
  git(cwd, "commit", "-q", "-m", "a submodule");
  const own = await treeOf(cwd, (dir) => (git(path.join(dir, "module"), "init", "-q"), write(path.join(dir, "module"), "work.txt")));
  assert.match(await own.done(), /it has .*files in 1 submodule, which pure does not look into/);
  assert.equal(await own.release(), true);
  // Commits of one that was set up, and whose folder is empty again.
  const hidden = await treeOf(cwd, (dir) => fs.mkdirSync(path.join(git(dir, "rev-parse", "--absolute-git-dir"), "modules")));
  await hidden.done();
  assert.equal(await hidden.release(), true);
  assert.ok(fs.existsSync(hidden.dir));
});

test("a folder that a link keeps there has no work, and the user is told so", async () => {
  const cwd = repository();
  const packages = tmp();
  write(packages, "x.js");
  const tree = await treeOf(cwd, (dir) => fs.symlinkSync(packages, path.join(dir, "built"), "junction"));
  await tree.done();
  const said = await releaseAll([{ name: "api", tree }]);
  if (fs.existsSync(tree.dir)) assert.match(said, /^1 worktree of the swarm stays, as its work is in your last commit, but a link or a program/);
  else assert.equal(said, undefined);
  assert.ok(fs.existsSync(path.join(packages, "x.js")));
});

test("a commit that HEAD was moved away from is told and keeps the worktree; an amended one, or one on a branch, does not", async () => {
  const cwd = repository();
  const lost = await treeOf(cwd, (dir) => (write(dir, "a.txt"), commit(dir, "work"), git(dir, "reset", "-q", "--hard", "HEAD~1")));
  assert.match(await lost.done(), /it has 1 commit that its HEAD was moved away from, the last [0-9a-f]{12}\. None/);
  assert.equal(await lost.release(), true);
  const kept = await treeOf(cwd, (dir) => {
    write(dir, "a.txt");
    commit(dir, "work");
    git(dir, "branch", "mine");
    git(dir, "reset", "-q", "--hard", "HEAD~1");
    write(dir, "b.txt");
    commit(dir, "first try");
    git(dir, "commit", "-q", "--amend", "-m", "second try");
  });
  assert.match(await kept.done(), /it has 1 commit since, the last [0-9a-f]{12}\. None/);
  git(cwd, "checkout", "-q", "--", ".");
  git(cwd, "merge", "-q", git(kept.dir, "rev-parse", "HEAD"));
  assert.equal(await kept.release(), false);
  assert.equal(fs.existsSync(kept.dir), false);
});

test("a picked commit counts as there only when it is the same to the letter", async () => {
  const cwd = repository();
  write(cwd, "code.py", "if a:\n    b()\n    c()\n");
  git(cwd, "checkout", "-q", "--", "sub");
  commit(cwd, "code");
  const tree = await treeOf(cwd, (dir) => (write(dir, "code.py", "if a:\n    b()\nc()\n"), commit(dir, "indent")));
  write(cwd, "code.py", "if a:\n    b()\n  c()\n");
  commit(cwd, "another indent");
  assert.equal(await tree.release(), true);
});

test("what git ignores, and the stash, are told", async () => {
  const cwd = repository();
  const tree = await treeOf(cwd, (dir) => write(dir, "built"));
  assert.match(await tree.done(), /nothing is changed there, besides 1 path that git ignores\.$/);
  const stashed = await treeOf(cwd, (dir) => (write(path.join(dir, "sub"), "a.txt", "two\n"), git(dir, "stash", "-q")));
  assert.match(
    await stashed.done(),
    /nothing is changed there\. Meanwhile the repository got a stash entry made on no branch: git does not say by which worker\.$/,
  );
  for (const t of [tree, stashed]) assert.equal(await t.release(), false);
});

test("the lock of a pure that was killed is taken away; one of a pure that runs, or of the user, is not", async () => {
  const cwd = repository();
  const lock = (tree, ...why) => git(cwd, "worktree", "lock", ...why, tree.dir);
  const gone = spawnSync(process.execPath, ["-e", ""]).pid;
  const killed = await treeOf(cwd);
  await killed.done();
  lock(killed, "--reason", `pure ${gone}`);
  fs.rmSync(killed.dir, { recursive: true });
  await killed.make();
  assert.ok(killed.there, "made again, though it was locked and its folder gone");
  await killed.done();
  lock(killed, "--reason", `pure ${gone}`);
  assert.equal(await killed.release(), false);

  const other = await treeOf(cwd);
  await other.done();
  lock(other, "--reason", `pure ${process.ppid}`);
  await assert.rejects(
    other.make(),
    new RegExp(`another pure, process ${process.ppid}, has a worker at work in it.* git worktree unlock "`.replace(" git", " `git")),
  );
  assert.equal(await other.release(), true);
  git(cwd, "worktree", "unlock", other.dir);
  // A process of the system: it runs, though it is not ours to signal.
  lock(other, "--reason", `pure ${process.platform === "win32" ? 4 : 1}`);
  await assert.rejects(other.make(), /another pure, process [14], has/);
  const mine = await treeOf(cwd);
  await mine.done();
  lock(mine);
  await mine.make();
  await mine.done();
  assert.equal(await mine.release(), true, "the user's own lock");
});

test("a folder that is left when git has removed the worktree is none", async () => {
  const cwd = repository();
  const tree = await treeOf(cwd);
  await tree.done();
  git(cwd, "worktree", "remove", tree.dir);
  fs.mkdirSync(tree.dir);
  assert.equal(tree.there, false);
  await tree.make();
  assert.ok(fs.existsSync(path.join(tree.dir, "sub", "a.txt")), "the next task begins in a whole one");
  await tree.done();
  // A program that is in the folder keeps git from removing all of it.
  git(cwd, "worktree", "remove", tree.dir);
  fs.mkdirSync(tree.dir);
  assert.equal(await tree.release(), false, "it has no work");
  assert.equal(fs.existsSync(tree.dir), false);
  // That of a repository which is somewhere else now may have work.
  fs.mkdirSync(tree.dir);
  write(tree.dir, "work.txt");
  assert.equal(await tree.release(), true);
  await assert.rejects(tree.make(), /is no worktree any more and still has files in it: move them away or delete the folder first/);
  assert.ok(fs.existsSync(path.join(tree.dir, "work.txt")));
});

test("a worktree with a submodule that nobody set up goes, and so does one with a file whose line ends git would change", async () => {
  const cwd = repository();
  git(cwd, "checkout", "-q", "--", ".");
  write(cwd, "ends.txt", "a\r\nb\r\n");
  commit(cwd, "before");
  write(cwd, ".gitattributes", "ends.txt text eol=lf\n");
  git(cwd, "add", ".gitattributes");
  git(cwd, "update-index", "--add", "--cacheinfo", `160000,${git(cwd, "rev-parse", "HEAD")},module`);
  git(cwd, "commit", "-q", "-m", "after");
  const tree = await treeOf(cwd, (dir) => fs.utimesSync(path.join(dir, "ends.txt"), 1, 1));
  assert.match(git(tree.dir, "status", "--porcelain"), /M ends\.txt/, "for git it is changed");
  assert.match(await tree.done(), /nothing is changed there\.$/);
  assert.equal(await tree.release(), false);
  const changed = await treeOf(cwd, (dir) => write(dir, "ends.txt", "a\r\nc\r\n"));
  assert.match(await changed.done(), /1 path not committed/);
  assert.equal(await changed.release(), true);
});
