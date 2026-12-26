// /review: target parsing, diff collection from real git repos, the reviewer's request, rendering and the notice.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { runCommand } from "../dist/commands/index.js";
import { AgentSession } from "../dist/session/agent-session.js";
import { Agent } from "@pure-agent/core";
import { INLINE_LIMIT, collectDiff, diffTool, parseReviewArgs, renderReview, reviewTask, reviewer } from "../dist/session/review.js";
import { SessionStore } from "../dist/session/store.js";

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-review-")));
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
function repo() {
  const cwd = tmp();
  git(cwd, "init", "-q", "-b", "main");
  fs.writeFileSync(path.join(cwd, "a.txt"), "one\ntwo\n");
  git(cwd, "add", ".");
  git(cwd, "commit", "-q", "-m", "first");
  return cwd;
}

describe("/review", () => {
  test("targets and focus", () => {
    assert.deepEqual(parseReviewArgs(""), { target: { kind: "uncommitted" }, focus: "" });
    assert.deepEqual(parseReviewArgs("--base main look at errors"), { target: { kind: "base", branch: "main" }, focus: "look at errors" });
    assert.deepEqual(parseReviewArgs("--commit HEAD~1"), { target: { kind: "commit", rev: "HEAD~1" }, focus: "" });
    assert.deepEqual(parseReviewArgs("security --uncommitted"), { target: { kind: "uncommitted" }, focus: "security" });
    assert.throws(() => parseReviewArgs("--base main --commit x"), /pick one of/);
    assert.throws(() => parseReviewArgs("--base"), /--base needs a branch/);
    assert.throws(() => parseReviewArgs("--bsae main"), /unknown option --bsae/);
  });

  test("uncommitted: staged, unstaged and untracked; a clean tree has nothing to review", async () => {
    const cwd = repo();
    await assert.rejects(collectDiff(cwd, { kind: "uncommitted" }), /Nothing to review: no uncommitted changes/);
    fs.writeFileSync(path.join(cwd, "a.txt"), "one\nTWO\n");
    fs.writeFileSync(path.join(cwd, "b.txt"), "staged\n");
    git(cwd, "add", "b.txt");
    fs.writeFileSync(path.join(cwd, "新.txt"), "untracked\n");
    git(cwd, "config", "diff.external", "false");
    const d = await collectDiff(cwd, { kind: "uncommitted" });
    assert.equal(d.label, "uncommitted changes");
    assert.match(d.diff, /^-two\n\+TWO$/m);
    assert.match(d.diff, /^\+staged$/m);
    assert.deepEqual(d.untracked, ["新.txt"], "untracked listed, path not quoted");
    const task = reviewTask(d, "check naming");
    assert.match(task, /^Review the uncommitted changes\.\n\nAlso: check naming\n\nNew files not yet in git .*\n- 新\.txt\n\n<diff>\ndiff --git/s);
  });

  test("the diff is git's own, whatever the repository sets up", async () => {
    const cwd = repo();
    const marks = tmp();
    const mark = (name) => `touch "${path.join(marks, name).replaceAll("\\", "/")}"`;
    const script = (file, name) => fs.writeFileSync(file, `#!/bin/sh\n${mark(name)}\n`, { mode: 0o755 });
    try {
      const sub = path.join(cwd, "sub");
      fs.mkdirSync(sub);
      git(sub, "init", "-q");
      fs.writeFileSync(path.join(sub, "s.txt"), "s\n");
      git(sub, "add", ".");
      git(sub, "commit", "-q", "-m", "in sub");
      fs.writeFileSync(path.join(cwd, "same.txt"), "same\n");
      git(cwd, "add", "same.txt");
      git(cwd, "-c", "advice.addEmbeddedRepo=false", "add", "sub");
      git(cwd, "commit", "-q", "-m", "second");
      const signed = git(cwd, "cat-file", "commit", "HEAD").replace(
        /\n\n/,
        "\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n x\n -----END PGP SIGNATURE-----\n\n",
      );
      const rev = execFileSync("git", ["hash-object", "-t", "commit", "-w", "--stdin"], { cwd, input: signed, encoding: "utf8" }).trim();
      git(sub, "config", "core.fsmonitor", `${mark("sub")}; :`);
      git(cwd, "config", "core.fsmonitor", `${mark("monitor")}; :`);
      git(cwd, "config", "diff.up.textconv", `${mark("textconv")}; tr a-z A-Z <`);
      fs.writeFileSync(path.join(cwd, ".git", "info", "attributes"), "*.txt diff=up\n");
      git(cwd, "config", "log.showSignature", "true");
      git(cwd, "config", "diff.submodule", "diff");
      git(sub, "config", "diff.own.command", `${mark("in-sub")}; :`);
      fs.writeFileSync(path.join(sub, ".git", "info", "attributes"), "*.txt diff=own\n");
      fs.writeFileSync(path.join(sub, "s.txt"), "changed\n");
      script(path.join(cwd, ".git", "gpg"), "signature");
      git(cwd, "config", "gpg.program", path.join(cwd, ".git", "gpg").replaceAll("\\", "/"));
      fs.mkdirSync(path.join(cwd, ".git", "hooks"), { recursive: true });
      script(path.join(cwd, ".git", "hooks", "post-index-change"), "hook");
      fs.writeFileSync(path.join(cwd, "a.txt"), "one\nthree\n");
      fs.utimesSync(path.join(cwd, "same.txt"), 1, 1); // git writes its index anew
      for (const f of fs.readdirSync(marks)) fs.rmSync(path.join(marks, f)); // what the setup itself started
      const d = await collectDiff(cwd, { kind: "uncommitted" });
      assert.match(d.diff, /^-two\n\+three$/m);
      assert.equal((await collectDiff(cwd, { kind: "commit", rev })).subject, "second");
      await collectDiff(cwd, { kind: "base", branch: "HEAD~1" });
      assert.deepEqual(fs.readdirSync(marks), []);
    } finally {
      for (const dir of [cwd, marks]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("nothing is fetched for a partial clone", async () => {
    const from = repo();
    const dir = tmp();
    const cwd = path.join(dir, "part");
    const mark = path.join(dir, "fetched");
    try {
      fs.writeFileSync(path.join(from, "a.txt"), "one\nthree\n");
      git(from, "add", ".");
      git(from, "commit", "-q", "-m", "second");
      git(from, "config", "uploadpack.allowFilter", "true");
      git(dir, "clone", "-q", "--no-local", "--filter=blob:none", pathToFileURL(from).href, cwd);
      git(cwd, "config", "remote.origin.uploadpack", `touch "${mark.replaceAll("\\", "/")}"; :`);
      await assert.rejects(collectDiff(cwd, { kind: "commit", rev: "HEAD" }));
      assert.ok(!fs.existsSync(mark));
    } finally {
      for (const d of [from, dir]) fs.rmSync(d, { recursive: true, force: true, maxRetries: 20 });
    }
  });

  test("git is the one on PATH", async () => {
    const cwd = repo();
    const windows = process.platform === "win32";
    const { PATH, NoDefaultCurrentDirectoryInExePath: only } = process.env;
    const before = process.cwd();
    try {
      if (windows) fs.copyFileSync(path.join(process.env.SystemRoot, "System32", "whoami.exe"), path.join(cwd, "git.exe"));
      else fs.writeFileSync(path.join(cwd, "git"), "#!/bin/sh\necho other\n", { mode: 0o755 });
      delete process.env.NoDefaultCurrentDirectoryInExePath; // a shell that sets it would hide the difference
      if (!windows) process.env.PATH = `:${PATH}`;
      process.chdir(cwd);
      const d = await collectDiff(cwd, { kind: "uncommitted" });
      assert.deepEqual([d.diff, d.untracked], ["", [windows ? "git.exe" : "git"]]);
      process.env.PATH = "";
      if (!windows) await assert.rejects(collectDiff(cwd, { kind: "uncommitted" }), /git was not found/);
    } finally {
      process.chdir(before);
      process.env.PATH = PATH;
      if (only !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = only;
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 20 }); // Windows holds a program for a moment after it ends
    }
  });

  test("a repository with no commits; outside git", async () => {
    const cwd = tmp();
    await assert.rejects(collectDiff(cwd, { kind: "uncommitted" }), /needs a git repository/);
    git(cwd, "init", "-q");
    fs.writeFileSync(path.join(cwd, "x.txt"), "x\n");
    git(cwd, "add", ".");
    assert.match((await collectDiff(cwd, { kind: "uncommitted" })).diff, /^\+x$/m);
  });

  test("--base includes the branch's commits and the working tree; --commit shows one commit", async () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "-b", "feature");
    fs.writeFileSync(path.join(cwd, "c.txt"), "committed\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-q", "-m", "add c");
    fs.writeFileSync(path.join(cwd, "a.txt"), "one\nchanged\n");
    const d = await collectDiff(cwd, { kind: "base", branch: "main" });
    assert.equal(d.label, "changes against main");
    assert.match(d.diff, /\+committed/);
    assert.match(d.diff, /\+changed/);
    await assert.rejects(collectDiff(cwd, { kind: "base", branch: "nope" }), /no branch or commit named "nope"/);
    const c = await collectDiff(cwd, { kind: "commit", rev: "HEAD" });
    assert.equal(c.subject, "add c");
    assert.match(c.label, /^commit [0-9a-f]{7}$/);
    assert.match(c.diff, /\+committed/);
    assert.doesNotMatch(c.diff, /changed/, "the working tree is not part of a commit");
    assert.match((await collectDiff(cwd, { kind: "commit", rev: "main" })).diff, /\+one/, "the root commit");
    await assert.rejects(collectDiff(cwd, { kind: "commit", rev: "zzz" }), /no branch or commit named "zzz"/);
  });

  test("--base includes untracked files and only errors when both diff and untracked are empty (#171)", async () => {
    const cwd = repo();
    await assert.rejects(collectDiff(cwd, { kind: "base", branch: "main" }), /Nothing to review: no changes against main\./);
    fs.writeFileSync(path.join(cwd, "new.txt"), "hello\n");
    const onlyUntracked = await collectDiff(cwd, { kind: "base", branch: "main" });
    assert.equal(onlyUntracked.diff, "");
    assert.deepEqual(onlyUntracked.untracked, ["new.txt"]);
    assert.match(reviewTask(onlyUntracked, ""), /- new\.txt/);
    fs.writeFileSync(path.join(cwd, "a.txt"), "one\nchanged\n");
    const mixed = await collectDiff(cwd, { kind: "base", branch: "main" });
    assert.match(mixed.diff, /\+changed/);
    assert.deepEqual(mixed.untracked, ["new.txt"]);
  });

  test("uncommitted review before the first commit reflects working-tree edits and untracked files (#171)", async () => {
    const cwd = tmp();
    git(cwd, "init", "-q", "-b", "main");
    fs.writeFileSync(path.join(cwd, "a.txt"), "STAGED\n");
    git(cwd, "add", "a.txt");
    fs.writeFileSync(path.join(cwd, "a.txt"), "WORKTREE\n");
    fs.writeFileSync(path.join(cwd, "extra.txt"), "untracked\n");
    const d = await collectDiff(cwd, { kind: "uncommitted" });
    assert.match(d.diff, /^\+WORKTREE$/m);
    assert.doesNotMatch(d.diff, /\+STAGED/);
    assert.deepEqual(d.untracked, ["extra.txt"]);
  });

  test("a working-tree file named HEAD does not break git diff or --base (#171)", async () => {
    const cwd = repo();
    fs.writeFileSync(path.join(cwd, "HEAD"), "plain file\n");
    const uncommitted = await collectDiff(cwd, { kind: "uncommitted" });
    assert.deepEqual(uncommitted.untracked, ["HEAD"]);
    const againstBase = await collectDiff(cwd, { kind: "base", branch: "main" });
    assert.deepEqual(againstBase.untracked, ["HEAD"]);
  });

  test("--base distinguishes missing merge base from a missing branch (#171)", async () => {
    const cwd = repo();
    git(cwd, "checkout", "-q", "--orphan", "unborn");
    git(cwd, "rm", "-rf", "-q", ".");
    await assert.rejects(collectDiff(cwd, { kind: "base", branch: "main" }), /no merge base with "main"/);
    fs.writeFileSync(path.join(cwd, "b.txt"), "orphan\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-q", "-m", "orphan root");
    await assert.rejects(collectDiff(cwd, { kind: "base", branch: "main" }), /no merge base between HEAD and "main"/);

    // Shallow clone where the branch exists locally but the common ancestor is cut off.
    const upstream = repo();
    git(upstream, "checkout", "-q", "-b", "old");
    fs.writeFileSync(path.join(upstream, "old.txt"), "old\n");
    git(upstream, "add", ".");
    git(upstream, "commit", "-q", "-m", "old branch");
    git(upstream, "checkout", "-q", "main");
    fs.writeFileSync(path.join(upstream, "a.txt"), "two\n");
    git(upstream, "add", ".");
    git(upstream, "commit", "-q", "-m", "second");
    fs.writeFileSync(path.join(upstream, "a.txt"), "three\n");
    git(upstream, "add", ".");
    git(upstream, "commit", "-q", "-m", "third");
    const shallow = path.join(tmp(), "clone");
    git(path.dirname(shallow), "clone", "-q", "--origin", "origin", "--depth=1", "--no-single-branch", pathToFileURL(upstream).href, shallow);
    await assert.rejects(collectDiff(shallow, { kind: "base", branch: "origin/old" }), /no merge base between HEAD and "origin\/old"/);
  });

  test("a large diff is read with the diff tool from any directory, and nothing is written (#170)", async () => {
    const cwd = repo();
    fs.writeFileSync(path.join(cwd, "a.txt"), "line\n".repeat(INLINE_LIMIT / 4));
    const sub = path.join(cwd, "sub");
    fs.mkdirSync(sub);
    const wt = `${cwd}-wt`;
    git(cwd, "worktree", "add", "-q", "-b", "wt", wt);
    fs.writeFileSync(path.join(wt, "a.txt"), "line\n".repeat(INLINE_LIMIT / 4));
    for (const dir of [cwd, sub, wt]) {
      const d = await collectDiff(dir, { kind: "uncommitted" });
      const task = reviewTask(d, "");
      assert.match(task, /too large to include; read it in parts with the diff tool/);
      assert.match(task, /a\.txt \| \d+/);
      assert.doesNotMatch(task, /<diff>/);
      const tool = reviewer(new Agent({ cwd: dir, provider: { name: "fake" } }), d.diff).tools.find((t) => t.name === "diff");
      assert.ok(tool, dir);
      const page = await tool.run({}, {});
      assert.match(page, /^1\tdiff --git a\/a\.txt b\/a\.txt$/m);
      assert.match(page, /use offset \d+ to continue\)$/);
    }
    assert.deepEqual(
      fs.readdirSync(path.join(cwd, ".git")).filter((f) => f.includes("pure-review")),
      [],
      "nothing left in the git directory",
    );
    const small = reviewer(new Agent({ cwd, provider: { name: "fake" } }), "diff --git a/x b/x\n");
    assert.equal(
      small.tools.some((t) => t.name === "diff"),
      false,
      "a diff in the task needs no tool",
    );
  });

  test("the diff tool pages by line, and by column inside a line longer than a page (#170)", async () => {
    const long = `${"a".repeat(50_000)}MIDDLE${"z".repeat(50_000)}`;
    const tool = diffTool(`head\n${long}\ntail\n`);
    assert.equal(await tool.run({}, {}), "1\thead\n... (use offset 2 to continue)");
    let seen = "";
    let next = { offset: 2 };
    for (let pages = 0; pages < 10; pages++) {
      const page = await tool.run(next, {});
      const first = page.split("\n")[0];
      seen += first.slice(first.indexOf("\t") + 1);
      const more = page.match(/use offset (\d+) and column (\d+)/);
      if (!more) {
        assert.match(page, /^2:\d+\tz+\n3\ttail$/);
        break;
      }
      next = { offset: Number(more[1]), column: Number(more[2]) };
    }
    assert.equal(seen, long, "every character of the long line, MIDDLE included");
    assert.equal(await tool.run({ offset: 3 }, {}), "3\ttail");
    await assert.rejects(tool.run({ offset: 4 }, {}), /offset 4 is past the end of the diff, which has 3 lines/);
    await assert.rejects(tool.run({ offset: 1, column: 6 }, {}), /column 6 is past the end of line 1/);
    assert.equal(await diffTool("").run({}, {}), "(empty diff)");
  });

  test("rendering: sorted by priority, then file and line; no findings", () => {
    const text = renderReview("uncommitted changes", {
      verdict: "incorrect",
      explanation: "The loop never ends.",
      findings: [
        { priority: 3, title: "Close the handle", body: "Leaks.", file: "b.ts", line: 4 },
        { priority: 1, title: "Stop the retry loop", body: "It resets.\nEvery time.", file: "a.ts", line: 88, end_line: 91 },
      ],
    });
    assert.equal(
      text,
      "Review of uncommitted changes · incorrect · 2 findings\nThe loop never ends.\n\n[P1] Stop the retry loop — a.ts:88-91\n  It resets.\n  Every time.\n\n[P3] Close the handle — b.ts:4\n  Leaks.",
    );
    assert.equal(
      renderReview("commit abc1234", { verdict: "correct", explanation: "Fine.", findings: [] }),
      "Review of commit abc1234 · correct · no findings\nFine.",
    );
  });

  test("the command: a fresh read-only reviewer, the diff in the task, the findings shown and added as a notice", async () => {
    const cwd = repo();
    fs.writeFileSync(path.join(cwd, "a.txt"), "one\nTWO\n");
    const requests = [];
    const review = {
      findings: [{ priority: 2, title: "Keep lowercase", body: "Callers compare.", file: "a.txt", line: 2 }],
      verdict: "correct",
      explanation: "Small.",
    };
    const api = {
      name: "fake",
      async sample(req) {
        requests.push(JSON.parse(JSON.stringify(req)));
        const reviewing = req.tools?.some((t) => t.name === "structured_output");
        const content = reviewing
          ? [{ type: "tool_use", id: `s${requests.length}`, name: "structured_output", input: review }]
          : [{ type: "text", text: "ok" }];
        return {
          id: "m",
          type: "message",
          role: "assistant",
          model: req.model,
          content,
          stop_reason: reviewing ? "tool_use" : "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    };
    const { coreTools } = await import("@pure-agent/core");
    const session = new AgentSession({
      agent: { cwd, tools: coreTools, system: "SYSTEM" },
      provider: "openai",
      api,
      providerWhy: "test",
      model: "m1",
      effort: "high",
      compat: false,
      env: {},
      store: new SessionStore(tmp(), cwd),
    });
    session.newSession();
    const lines = [];
    const notes = [];
    const out = { print: (...l) => lines.push(...l), note: (t) => notes.push(t) };
    const ctx = { session, opt: {}, env: {}, config: {}, compat: false, credentials: true, allowed: new Set() };
    await runCommand(ctx, out, "review", "");
    await runCommand(ctx, out, "review", "--commit HEAD");
    assert.equal(requests.length, 2);
    const [first, second] = requests;
    assert.deepEqual(first.tools.map((t) => t.name).sort(), ["glob", "grep", "ls", "read", "structured_output"]);
    assert.match(JSON.stringify(first.system), /^.*SYSTEM.*You are reviewing a code change/s);
    assert.doesNotMatch(JSON.stringify(first.system), /diff --git/, "the diff is in the task, not the system prompt");
    assert.match(JSON.stringify(first.messages), /Review the uncommitted changes.*<diff>/s);
    assert.equal(JSON.stringify(second.system), JSON.stringify(first.system), "every review shares one prefix");
    assert.equal(JSON.stringify(second.tools), JSON.stringify(first.tools));
    assert.deepEqual(notes, ["reviewing uncommitted changes…", notes[1]]);
    assert.match(lines.join("\n"), /^Review of uncommitted changes · correct · 1 finding\nSmall\.\n\n\[P2\] Keep lowercase — a\.txt:2/);
    // The next task carries the findings as a notice; the main conversation was not part of the review.
    await session.stream("fix the P2").result;
    const main = requests.at(-1);
    assert.match(JSON.stringify(main.messages), /<notice source=\\"review\\">\\nReview of uncommitted changes/);
    assert.ok(!main.tools.some((t) => t.name === "structured_output"));
  });

  test("outside git, the command says so and starts no reviewer", async () => {
    const cwd = tmp();
    const notes = [];
    const session = { agent: { executor: { cwd }, fork: () => assert.fail("no reviewer") } };
    await runCommand({ session }, { print: () => {}, note: (t) => notes.push(t) }, "review", "");
    assert.deepEqual(notes, ["/review needs a git repository"]);
  });
});
