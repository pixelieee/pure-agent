// Which folder stands for a project (common/main-repo.ts).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { mainRepo } from "../dist/common/main-repo.js";
import { tmp } from "./cli-harness.mjs";

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    windowsHide: true,
    stdio: "pipe",
    env: { ...process.env, GIT_CONFIG_GLOBAL: path.join(cwd, "none"), GIT_CONFIG_NOSYSTEM: "1" },
  });
const sub = (...parts) => (fs.mkdirSync(path.join(...parts), { recursive: true }), path.join(...parts));

describe("mainRepo()", () => {
  test("a repository's root for any folder in it, and the same for its worktrees", () => {
    const [home, repo] = [tmp(), tmp()];
    git(repo, "init", "-q");
    git(repo, "commit", "-q", "--allow-empty", "-m", "one");
    const wt = path.join(tmp(), "wt");
    git(repo, "worktree", "add", "-q", "-b", "wt", wt);
    assert.equal(mainRepo(repo, home), repo);
    assert.equal(mainRepo(sub(repo, "a", "b"), home), repo);
    assert.equal(mainRepo(wt, home), repo);
    assert.equal(mainRepo(sub(wt, "a"), home), repo);
  });

  test("a submodule is its own project, and its worktrees belong to it", () => {
    const [home, dir] = [tmp(), tmp()];
    const [other, main] = [sub(dir, "other"), sub(dir, "main")];
    for (const d of [other, main]) git(d, "init", "-q");
    git(other, "commit", "-q", "--allow-empty", "-m", "one");
    git(main, "-c", "protocol.file.allow=always", "submodule", "--quiet", "add", other, "part");
    const wt = path.join(dir, "wt");
    git(path.join(main, "part"), "worktree", "add", "-q", "-b", "wt", wt);
    assert.equal(mainRepo(path.join(main, "part"), home), path.join(main, "part"));
    assert.equal(mainRepo(wt, home), path.join(main, "part"));
    // The settings are a file that somebody can have sent: one line of many spaces is read as fast as any.
    const settings = path.join(main, ".git", "modules", "part", "config");
    fs.writeFileSync(settings, `[core]\n\tworktree = ${" ".repeat(12_000)}""a\n`);
    const start = process.cpuUsage();
    assert.equal(mainRepo(wt, home), path.join(main, ".git", "modules", "part"));
    assert.ok(process.cpuUsage(start).user < 2e6, "under two seconds of work");
  });

  test("outside a repository, or in one that holds the home directory: the folder itself", () => {
    const [home, dir] = [tmp(), tmp()];
    assert.equal(mainRepo(sub(dir, "a"), home), path.join(dir, "a"));
    sub(home, ".git");
    assert.equal(mainRepo(sub(home, "work"), home), path.join(home, "work"));
  });

  test("a folder that only says it is a worktree of a repository does not count as one", () => {
    const [home, repo, other] = [tmp(), tmp(), tmp()];
    const own = sub(repo, ".git", "worktrees", "wt");
    fs.writeFileSync(path.join(other, ".git"), `gitdir: ${own}\n`);
    assert.equal(mainRepo(other, home), other);
    fs.writeFileSync(path.join(own, "gitdir"), `${path.join(tmp(), ".git")}\n`);
    assert.equal(mainRepo(other, home), other);
    fs.writeFileSync(path.join(own, "gitdir"), `${path.join(other, ".git")}\n`);
    assert.equal(mainRepo(other, home), repo);
    fs.writeFileSync(path.join(other, ".git"), "nonsense");
    assert.equal(mainRepo(other, home), other);
  });
});
