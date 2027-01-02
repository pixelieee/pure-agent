// A worker in a git worktree of its own: what is in it, what the lead is told, and when it goes. Real git, in temporary
// repositories; what the workers do is scripted.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { workerArgs } from "../dist/cli/args.js";
import { HookApprovals, hookSet, loadHooks } from "../dist/config/hooks.js";
import { checkWorktree, trustIn } from "../dist/config/worktree-setup.js";
import { Swarm } from "../dist/session/swarm.js";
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
  assert.match(await swarm.close(), /^1 worktree of the swarm has work that the project's last commit does not, and stays: api: /);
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

  const check = () => {
    throw new Error("commit it first");
  };
  const cwd = repository();
  const other = setup(t, cwd, { check });
  assert.ok(swarmTools(other.swarm, () => [GENERAL])[0].inputSchema.properties.worktree);
  other.start("a");
  assert.match(await other.report(), /its worktree could not be made: commit it first/);
  assert.deepEqual([other.begun, fs.readdirSync(other.folder)], [[], []], "no worker began, and nothing is left");
});

test("git runs no filter program that the repository's own settings have", async (t) => {
  const cwd = repository();
  const ran = path.join(tmp(), "ran").replaceAll("\\", "/");
  git(cwd, "config", "filter.x.smudge", `touch '${ran}'; cat`);
  fs.writeFileSync(path.join(cwd, ".git", "info", "attributes"), "*.txt filter=x\n");
  const { start, report } = setup(t, cwd);
  start("a");
  assert.match(await report(), /its worktree could not be made: the repository's own git settings have a filter program/);
  assert.equal(fs.existsSync(ran), false);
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
  assert.deepEqual(trustIn(hooks, none), { mcp: [], hooks: [] });
  hooks.approve([hooks.id(hooks.defs[0])]);
  const trust = trustIn(hooks, none).hooks;
  assert.deepEqual(trust, [hooks.id(hooks.defs[0])]);
  const there = hookSet(loadHooks(home, copy), { home, projectDir: copy, approvals, trust });
  assert.deepEqual(there.defs.map(there.status), ["runs", "pending"]);
  checkWorktree(project, copy, hooks);
  fs.writeFileSync(path.join(copy, "guard.mjs"), "2");
  assert.throws(() => checkWorktree(project, copy, hooks), /a hook's script is not in the last commit/);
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
