// Which commits of a worker's worktree the project does not have: those that a rebase, a reset or another step left out.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { commit, git, repository, treeOf, write } from "./worktree-repository.mjs";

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

test("so does one that git took out in words that pure does not know", async () => {
  const cwd = repository();
  const tree = await treeOf(cwd, (dir) => {
    for (const name of ["a", "b"]) write(dir, `${name}.txt`), commit(dir, name);
    // As "git history drop HEAD~1", which only a new git has: the commit "b" is made again on the one before "a".
    const files = git(dir, "merge-tree", "--write-tree", "--merge-base=HEAD~1", "HEAD~2", "HEAD");
    git(dir, "update-ref", "-m", "drop: dropping HEAD~1", "HEAD", git(dir, "commit-tree", "-p", "HEAD~2", "-m", "b", files));
    git(dir, "read-tree", "HEAD");
    fs.rmSync(path.join(dir, "a.txt"));
  });
  assert.match(await tree.done(), /it has 1 commit since, .* and 1 commit that its HEAD was moved away from, the last [0-9a-f]{12}\. None/);
  git(cwd, "checkout", "-q", "--", ".");
  git(cwd, "merge", "-q", "--no-edit", git(tree.dir, "rev-parse", "HEAD"));
  assert.equal(await tree.release(), true);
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
