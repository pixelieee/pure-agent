import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("../scripts/check-pr-size.mjs", import.meta.url));

// In a git hook GIT_DIR names the real repository, and these commands would change that one.
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_")));

/** A repo where main moved on after the PR branched: old base → main (+300 lines), PR (+5 lines). */
function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pr-size-"));
  const git = (...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env }).trim();
  git("init", "-q", "-b", "main");
  git("config", "user.name", "t");
  git("config", "user.email", "t@example.com");
  git("config", "commit.gpgsign", "false");
  const write = (file, lines) => fs.writeFileSync(path.join(dir, file), Array.from({ length: lines }, (_, i) => `line ${i}`).join("\n") + "\n");
  write("a.js", 1);
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  const oldBase = git("rev-parse", "HEAD");
  git("switch", "-q", "-c", "pr");
  write("pr.js", 5);
  git("add", "-A");
  git("commit", "-q", "-m", "pr");
  git("switch", "-q", "main");
  write("main.js", 300);
  git("add", "-A");
  git("commit", "-q", "-m", "main moves on");
  return { dir, git, oldBase };
}

const run = (dir, base) => execFileSync(process.execPath, [script], { cwd: dir, encoding: "utf8", env: { ...env, BASE: base, LABELS: "" } });

describe("check-pr-size", () => {
  test("on GitHub's merge commit, counts only the PR even when the event's base sha is stale", (t) => {
    const { dir, git, oldBase } = repo();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    git("merge", "-q", "--no-ff", "-m", "merge pr", "pr");
    const out = run(dir, oldBase);
    assert.match(out, /size XS: 5 reviewed lines in 1 files/);
    assert.doesNotMatch(out, /main\.js/);
  });

  test("without a merge commit, falls back to base...HEAD", (t) => {
    const { dir, git, oldBase } = repo();
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    git("switch", "-q", "pr");
    assert.match(run(dir, oldBase), /size XS: 5 reviewed lines in 1 files/);
  });
});
