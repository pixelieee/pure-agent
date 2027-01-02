// A worker in a git worktree of its own: what is in it, what the lead is told, and when it goes. Real git, in temporary
// repositories; what the workers do is scripted.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { workerArgs } from "../dist/cli/args.js";
import { byFolder, gitIn } from "../dist/common/git.js";
import { HookApprovals, hookSet, loadHooks } from "../dist/config/hooks.js";
import { otherInWorktree, trustIn } from "../dist/config/worktree-setup.js";
import { Swarm } from "../dist/session/swarm.js";
import { releaseAll, Worktree } from "../dist/session/swarm-worktree.js";
import { noPrograms } from "../dist/session/worktree-work.js";
import { swarmTools } from "../dist/session/swarm-tools.js";
import { api, client, tmp } from "./cli-harness.mjs";

const GENERAL = { name: "general", description: "", source: "builtin" };
const never = new AbortController().signal;
const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" }).trim();
const commit = (cwd, message) => (git(cwd, "add", "-A"), git(cwd, "commit", "-q", "-m", message));

/** A repository with one commit, a change that is not committed, and a file that git ignores. */
function repository() {
  const cwd = fs.realpathSync.native(tmp());
  git(cwd, "init", "-q", "-b", "main");
  git(cwd, "config", "core.autocrlf", "false");
  fs.mkdirSync(path.join(cwd, "sub"));
  fs.writeFileSync(path.join(cwd, "sub", "a.txt"), "one\n");
  fs.writeFileSync(path.join(cwd, ".gitignore"), "built\n");
  commit(cwd, "first");
  fs.writeFileSync(path.join(cwd, "sub", "a.txt"), "not committed\n");
  fs.writeFileSync(path.join(cwd, "built"), "x");
  return cwd;
}

/** A worker that says where it is and what it sees; a message `write <file>` writes it, `end` ends the task. */
const CHILD = `const fs = require("fs");
  const say = (event) => console.log(JSON.stringify({ seq: 0, agent: "agent", time: 0, event }));
  const usage = { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 };
  let task;
  require("readline").createInterface({ input: process.stdin }).on("line", (l) => {
    const m = JSON.parse(l);
    if (m.type === "prompt") return say({ type: "user", content: (task = m.content) });
    if (m.type === "interrupt") return say({ type: "done", stopReason: "interrupted", turns: 0, result: "", usage });
    say({ type: "user", content: m.content, steer: true });
    if (m.content.startsWith("write ")) return fs.writeFileSync(m.content.slice(6), "new");
    say({ type: "done", stopReason: "end_turn", turns: 1, result: "did [" + task + "] in " + process.cwd() + " with " + fs.readdirSync("."), usage });
  });`;

function setup(t, cwd, opts = {}) {
  const events = [];
  const ctx = { agent: "agent", signal: new AbortController().signal, emit: (e) => events.push(e.event), attach: () => () => {} };
  const begun = [];
  const launch = (_role, _file, _prompt, at) => {
    begun.push(at);
    return { command: process.execPath, args: ["-e", `process.chdir(${JSON.stringify(at ?? cwd)});${CHILD}`], env: process.env };
  };
  const folder = path.join(tmp(), "worktrees");
  const dir = opts.dir ?? path.join(tmp(), "swarm");
  const { check, ...rest } = opts;
  const swarm = new Swarm({
    dir,
    cwd,
    offered: () => [GENERAL],
    roles: () => [GENERAL],
    launch,
    gate: () => false,
    worktrees: { folder, check },
    ...rest,
  });
  t.after(() => swarm.close());
  const start = (name, { own = true, after } = {}) => swarm.start(name, `task of ${name}`, undefined, ctx, undefined, after, own);
  const tell = (name, message) => swarm.send(name, message, ctx);
  const report = async () => (assert.equal(await swarm.wait(never), true), swarm.take().content);
  const whereIs = (name) => swarm.list().find((w) => w.name === name).worktree;
  return { swarm, dir, folder, events, begun, start, tell, report, whereIs };
}

test("a worker with a worktree works in a copy of the last commit, and the lead is told where its work is", async (t) => {
  const cwd = repository();
  const { swarm, folder, events, start, tell, report, whereIs } = setup(t, cwd);
  start("api");
  const dir = whereIs("api");
  assert.equal(path.dirname(dir), folder);
  assert.equal(events.find((e) => e.type === "subagent_start").worktree, dir);
  tell("api", "write new.txt"); // while the worktree is made: it waits
  tell("api", "end");
  const text = await report();
  const head = git(cwd, "rev-parse", "HEAD").slice(0, 12);
  assert.ok(text.includes(`It worked in its own worktree, ${JSON.stringify(dir)}, made from commit ${head}; it has 1 path not committed.`), text);
  assert.match(text, /with \.git,\.gitignore,new\.txt,sub/, "without the file that git ignores");
  assert.equal(fs.readFileSync(path.join(dir, "sub", "a.txt"), "utf8").trim(), "one", "the last commit, not what is open in the project");
  assert.equal(fs.existsSync(path.join(cwd, "new.txt")), false);
  assert.equal(git(cwd, "branch", "--list").split("\n").length, 1, "no branch is made");
  // It stays while it has work that the project lacks.
  assert.match(await swarm.close(), /^1 worktree of the swarm stays, as it has or may have work that the project's last commit lacks: api: /);
  assert.ok(fs.existsSync(path.join(dir, "new.txt")));
});

test("a worktree goes when the project has its work, also by a cherry-pick; the next task makes it again", async (t) => {
  const cwd = repository();
  const first = setup(t, cwd);
  for (const name of ["none", "picked", "open"]) first.start(name);
  for (const name of ["none", "picked", "open"]) first.tell(name, "end");
  await first.swarm.wait(never);
  while (first.swarm.active) await new Promise((r) => setImmediate(r));
  const [none, picked, open] = ["none", "picked", "open"].map(first.whereIs);
  for (const dir of [picked, open]) {
    fs.writeFileSync(path.join(dir, `${path.basename(dir)}.txt`), "x");
    commit(dir, "work");
  }
  git(cwd, "checkout", "-q", "--", ".");
  git(cwd, "commit", "-q", "--allow-empty", "-m", "the project went on");
  git(cwd, "cherry-pick", git(picked, "rev-parse", "HEAD"));
  assert.match(await first.swarm.close(), /^1 worktree .*: open: /);
  assert.deepEqual([none, picked, open].map(fs.existsSync), [false, false, true]);
  assert.equal(git(cwd, "worktree", "list").split("\n").length, 2);

  // What a real worker's process saves.
  for (const name of ["none", "open"]) {
    const log = [
      { type: "user", content: "x" },
      { type: "done", stopReason: "end_turn", turns: 1, result: "", usage: {} },
    ];
    fs.writeFileSync(path.join(first.dir, `w-${name}.jsonl`), log.map((e) => `${JSON.stringify(e)}\n`).join(""));
  }
  const past = { started: ["none", "open"], others: true };
  const later = setup(t, cwd, { dir: first.dir, past, worktrees: { folder: first.folder } });
  const told = later.swarm.earlier([]);
  assert.ok(told.includes(`It has its own worktree, ${JSON.stringify(open)}: what it changed is there.`), told);
  assert.ok(!told.includes(JSON.stringify(none)), "one that is gone is not named");
  later.tell("none", "more");
  later.tell("none", "end");
  assert.match(await later.report(), new RegExp(`made from commit ${git(cwd, "rev-parse", "HEAD").slice(0, 12)}; nothing is changed there`));
  assert.ok(fs.existsSync(none));
  assert.equal(await later.swarm.close(), undefined, "that the other stays was said before");
  assert.deepEqual([none, open].map(fs.existsSync), [false, true]);
});

test("one that builds on a worker with a worktree is told where the work is, and the worker itself what it has", async (t) => {
  const cwd = repository();
  const { swarm, dir, start, tell, report, whereIs } = setup(t, cwd);
  start("api");
  start("docs", { own: false, after: ["api"] });
  const prompt = (name) => fs.readFileSync(path.join(dir, `w-${name}.prompt.md`), "utf8");
  tell("api", "end");
  while (swarm.list()[1].state === "queued") await new Promise((r) => setImmediate(r));
  tell("docs", "end");
  const text = await report();
  assert.ok(text.includes(`It worked in its own worktree, ${JSON.stringify(whereIs("api"))}: what it changed is there`), text);
  assert.match(prompt("api"), /You work in your own git worktree, made from the project's last commit and on no branch/);
  assert.match(prompt("docs"), /may edit in this directory at the same time[\s\S]*- api, in its own worktree: your work builds on it/);
});

test("no worktree outside of a git repository, without a commit, or where the project's settings are not the committed ones", async (t) => {
  const plain = setup(t, tmp());
  assert.throws(() => plain.start("a"), /A worktree needs a git repository/);
  assert.deepEqual(plain.swarm.list(), []);
  assert.equal(swarmTools(plain.swarm, () => [GENERAL])[0].inputSchema.properties.worktree, undefined, "nor is it offered");

  const empty = tmp();
  git(empty, "init", "-q");
  const none = setup(t, empty);
  none.start("a");
  assert.match(await none.report(), /its worktree could not be made: the repository has no commit to copy/);

  const cwd = repository();
  const other = setup(t, cwd, { check: () => "the settings file" });
  assert.ok(swarmTools(other.swarm, () => [GENERAL])[0].inputSchema.properties.worktree);
  other.start("a");
  assert.match(await other.report(), /its worktree could not be made: the settings file is not in the last commit as it is here: commit it first/);
  assert.deepEqual([other.begun, fs.readdirSync(other.folder)], [[], []], "no worker began, and nothing is left");
});

test("git runs no program that the repository's own settings name", async (t) => {
  const ran = path.join(tmp(), "ran").replaceAll("\\", "/");
  const more = path.join(tmp(), "more");
  const runs = `touch '${ran}'; cat`;
  fs.writeFileSync(more, `[filter "x"]\n\tsmudge = "${runs}"\n`);
  const settings = [
    { "filter.x.smudge": runs },
    { "hook.x.command": runs, "hook.x.event": "post-checkout" },
    { "include.path": more },
    { "includeIf.gitdir:**/.git/worktrees/**.path": more },
    { "lfs.standalonetransferagent": "x" },
    { "lfs.customtransfer.x.path": runs },
    { "lfs.extension.x.smudge": runs },
  ];
  await Promise.all(
    settings.map(async (set) => {
      const cwd = repository();
      for (const [name, value] of Object.entries(set)) git(cwd, "config", name, value);
      fs.writeFileSync(path.join(cwd, ".git", "info", "attributes"), "*.txt filter=x\n");
      const { start, report } = setup(t, cwd);
      start("a");
      const text = await report();
      assert.match(
        text,
        /its worktree could not be made: the repository's own git settings have \\"[^"]+", and pure runs no program/,
        Object.keys(set)[0],
      );
    }),
  );
  assert.equal(fs.existsSync(ran), false);
});

test("nor one that is named only after the worktree was made, or when git can't say what is set", async () => {
  const cwd = repository();
  const tree = await treeOf(cwd);
  const file = path.join(cwd, ".git", "config");
  const was = fs.readFileSync(file, "utf8");
  git(cwd, "config", "filter.x.clean", "cat");
  assert.match(await tree.done(), /git could not say what is in it: .*filter\.x\.clean/);
  await assert.rejects(tree.make(), /filter\.x\.clean/);
  assert.equal(await tree.release(), true, "it stays");
  fs.writeFileSync(file, `${was}[include]\n\tpath = ${JSON.stringify(file.replaceAll("\\", "/"))}\n`); // includes itself
  await assert.rejects(noPrograms(cwd), (err) => err.code !== 1 && /include/.test(err.message));
  await assert.rejects(tree.make(), /include/);
  fs.writeFileSync(file, was);
  await tree.make();
  await tree.done();
  assert.equal(await tree.release(), false);
});

test("what git starts has no keys in its environment, and Git LFS fetches nothing", async (t) => {
  process.env.SOME_API_KEY = "k";
  t.after(() => delete process.env.SOME_API_KEY);
  const said = await gitIn(repository(), ["-c", 'alias.env=!echo "[$SOME_API_KEY] [$GIT_LFS_SKIP_SMUDGE]"', "env"]);
  assert.equal(said.trim(), "[] [1]");
});

test("a worktree that no longer has the project's settings takes no further task, and keeps its work", async (t) => {
  const cwd = repository();
  let other;
  const { start, tell, report, begun, whereIs } = setup(t, cwd, { check: () => other });
  start("a");
  tell("a", "end");
  await report();
  other = ".pure/config.json";
  write(whereIs("a"), "work.txt");
  tell("a", "more");
  assert.match(
    await report(),
    /its worktree could not be used: \.pure\/config\.json is not the same there as here: commit it, and bring the worktree/,
  );
  assert.equal(begun.length, 1);
  assert.ok(fs.existsSync(path.join(whereIs("a"), "work.txt")));
});

test("a saved worktree that is no folder of pure's own is left alone", async () => {
  const cwd = repository();
  const folder = path.join(tmp(), "worktrees");
  const elsewhere = path.join(tmp(), "theirs");
  git(cwd, "worktree", "add", "-q", "--detach", elsewhere);
  fs.mkdirSync(folder);
  fs.symlinkSync(elsewhere, path.join(folder, "link"), "junction");
  fs.symlinkSync(path.dirname(elsewhere), path.join(folder, "up"), "junction");
  for (const worktree of [path.join(folder, "link"), path.join(folder, "up", "theirs"), folder, elsewhere]) {
    const tree = Worktree.saved({ worktree }, cwd, { folder });
    await assert.rejects(tree.make(), /is not in the folder that this pure has for worktrees, .*, or is a link/, worktree);
    assert.equal(await tree.release(), true, worktree);
  }
  assert.ok(fs.existsSync(path.join(elsewhere, "sub", "a.txt")));
});

test("a worker that is stopped while its worktree is made never begins", async (t) => {
  const { swarm, begun, start } = setup(t, repository());
  start("a");
  assert.match(await swarm.stopWorker("a"), /^Stopped a\./);
  assert.deepEqual([swarm.list()[0].state, begun], ["stopped", []]);
  assert.equal(await swarm.close(), undefined);
  assert.equal(fs.existsSync(swarm.list()[0].worktree), false);
});

test("a subfolder of the repository is the worker's directory in its worktree", async (t) => {
  const cwd = repository();
  const { begun, start, tell, report, whereIs } = setup(t, path.join(cwd, "sub"));
  start("a");
  tell("a", "end");
  await report();
  assert.deepEqual(begun, [path.join(whereIs("a"), "sub")]);
  const args = workerArgs({ cwd: "C:/project" }, { model: "m", effort: "low", session: "s", cwd: "C:/copy" });
  assert.deepEqual(
    args.filter((a) => a.startsWith("--cwd")),
    ["--cwd=C:/copy"],
  );
});

test("a worker in a worktree runs the hooks that the user approved for the project, with the scripts that were approved", () => {
  const [home, project] = [tmp(), tmp()];
  const copy = tmp();
  for (const dir of [project, copy]) {
    fs.mkdirSync(path.join(dir, ".pure"));
    fs.writeFileSync(path.join(dir, "guard.mjs"), "1");
    const hooks = { PreToolUse: ["guard.mjs", "other.mjs"].map((file) => ({ hooks: [{ type: "command", command: ["node", file] }] })) };
    fs.writeFileSync(path.join(dir, ".pure", "config.json"), JSON.stringify({ hooks }));
  }
  const approvals = new HookApprovals(path.join(home, "approvals.json"));
  const hooks = hookSet(loadHooks(home, project), { home, projectDir: project, approvals });
  const none = { defs: [] };
  assert.deepEqual(trustIn(project, copy, hooks, none), { mcp: [], hooks: [] });
  hooks.approve([hooks.id(hooks.defs[0])]);
  const trust = trustIn(project, copy, hooks, none).hooks;
  assert.deepEqual([...new Set(trust)], [hooks.id(hooks.defs[0])]);
  const there = hookSet(loadHooks(home, copy), { home, projectDir: copy, approvals, trust });
  assert.deepEqual(there.defs.map(there.status), ["runs", "pending"]);
  assert.equal(otherInWorktree(project, copy, hooks), undefined);
  // git may write the script with other line ends there.
  for (const dir of [project, copy]) fs.writeFileSync(path.join(dir, "guard.mjs"), dir === copy ? "1\r\n2" : "1\n2");
  hooks.approve([hooks.id(hooks.defs[0])]);
  assert.equal(otherInWorktree(project, copy, hooks), undefined);
  const other = hookSet(loadHooks(home, copy), { home, projectDir: copy, approvals, trust: trustIn(project, copy, hooks, none).hooks });
  assert.equal(other.status(other.defs[0]), "runs");
  fs.writeFileSync(path.join(copy, "guard.mjs"), "2");
  assert.equal(otherInWorktree(project, copy, hooks), "a hook's script");
  assert.deepEqual(trustIn(project, copy, hooks, none).hooks, [hooks.id(hooks.defs[0])], "what a worker made of it is not trusted");
});

test("the whole program: the project's approved hook runs in the worktree, and settings that nobody committed keep a worker from starting", async () => {
  const cwd = repository();
  const command = [process.execPath, "-e", "require('fs').writeFileSync('hooked', '')"];
  const hooks = { PostToolUse: [{ matcher: "write", hooks: [{ type: "command", command }] }] };
  fs.mkdirSync(path.join(cwd, ".pure"));
  fs.writeFileSync(path.join(cwd, ".pure", "config.json"), JSON.stringify({ hooks }));
  const work = { id: "w1", name: "write", input: { path: "made.txt", content: "x" } };
  const begin = (name) => ({ tool: { id: `l-${name}`, name: "agent", input: { name, task: "write", worktree: true } } });
  let name = "early";
  api.reply = (b) => {
    const turns = b.messages.filter((m) => m.role === "assistant").length;
    if (!b.tools.some((t) => t.name === "send")) return turns ? { text: "ok" } : { tool: work };
    return JSON.stringify(b.messages).includes(`l-${name}`) ? { text: "ok" } : begin(name);
  };
  const home = tmp();
  const c = await client(["-C", cwd, "--swarm", "--trust-hooks", "--allow", "write"], { PURE_HOME: home });
  const notice = async () => {
    c.send({ type: "prompt", content: "go" });
    return (await c.until((l) => l.event?.type === "notice" && l.event.content.includes(`Worker ${name}`))).event.content;
  };
  assert.match(await notice(), /\.pure\/config\.json is not in the last commit as it is here: commit it first/);
  await c.until((l) => l.event?.type === "done" && l.agent === "agent");
  commit(cwd, "settings");
  name = "late";
  assert.match(await notice(), /With write and edit it had changed|it has 2 paths not committed/);
  const [dir] = fs.readdirSync(path.join(home, "worktrees"));
  assert.deepEqual(
    ["made.txt", "hooked"].map((f) => [fs.existsSync(path.join(home, "worktrees", dir, f)), fs.existsSync(path.join(cwd, f))]),
    [
      [true, false],
      [true, false],
    ],
  );
  await c.close();
});

/** A worktree by itself, made and with `work` done in it. */
async function treeOf(cwd, work = () => {}) {
  const tree = Worktree.for("a", cwd, { folder: path.join(tmp(), "worktrees") });
  await tree.make();
  await work(tree.dir);
  return tree;
}
const write = (dir, name, text = "x") => fs.writeFileSync(path.join(dir, name), text);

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
  await assert.rejects(tree.make());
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

test("the commit that a worktree was made from is saved when its worker begins; without one the lead is told so", async (t) => {
  const cwd = repository();
  const { dir, folder, start, tell, report, whereIs } = setup(t, cwd);
  start("api");
  tell("api", "end");
  const saved = () => JSON.parse(fs.readFileSync(path.join(dir, "w-api.json"), "utf8"));
  while (!saved().base) await new Promise((r) => setImmediate(r));
  assert.equal(saved().state, "working", "a pure that is killed now leaves it behind");
  await report();
  write(whereIs("api"), "a.txt");
  commit(whereIs("api"), "work");
  const again = new Worktree(cwd, whereIs("api"), { folder });
  assert.match(await again.done(), /made from a commit that is not known any more; it has 1 commit that your last commit lacks/);
});

test("a worker whose worktree is in the folder of another PURE_HOME does not begin in the project", async (t) => {
  const cwd = repository();
  const first = setup(t, cwd);
  first.start("api");
  first.tell("api", "end");
  await first.report();
  write(first.whereIs("api"), "new.txt");
  await first.swarm.close();
  fs.writeFileSync(path.join(first.dir, "w-api.jsonl"), `${JSON.stringify({ type: "user", content: "x" })}\n`);
  const later = setup(t, cwd, { dir: first.dir, past: { started: ["api"], others: true } });
  later.tell("api", "more");
  assert.match(await later.report(), /its worktree could not be used: .* is not in the folder that this pure has for worktrees/);
  assert.deepEqual(later.begun, []);
  assert.ok(fs.existsSync(path.join(first.whereIs("api"), "new.txt")));
});

test("after a worktree that could not be made, send says that the worker had done nothing", async (t) => {
  const cwd = tmp();
  git(cwd, "init", "-q");
  const { start, tell, report } = setup(t, cwd);
  start("a");
  await report();
  assert.equal(tell("a", "again"), "Sent. a had not done anything yet: it knows only this message. Its final message will reach you as a notice.");
  await report();
});
