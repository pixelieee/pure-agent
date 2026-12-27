// Which commands run in plan mode (modes/plan-commands.ts), and where links lead (common/links.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { contentStaysInside, staysInside } from "../dist/common/links.js";
import { planCommands } from "../dist/modes/plan-commands.js";

/** On Windows plan mode runs no command, and nothing else checks a path or PATH in this way. */
const elsewhere = { skip: process.platform === "win32" };

/** A working directory with files, and links to folders in it and outside. */
function project(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-plan-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const cwd = path.join(base, "work");
  for (const dir of ["work/src/deep", "work/mixed", "other"]) fs.mkdirSync(path.join(base, dir), { recursive: true });
  for (const file of ["work/a.txt", "work/src/b.txt", "other/c.txt"]) fs.writeFileSync(path.join(base, file), "x");
  fs.symlinkSync(path.join(cwd, "src"), path.join(cwd, "near"));
  fs.symlinkSync(path.join(base, "other"), path.join(cwd, "far"));
  fs.symlinkSync(path.join(base, "other"), path.join(cwd, "mixed", "far"));
  fs.symlinkSync(path.join(cwd, "gone"), path.join(cwd, "dangling"));
  return cwd;
}
const PATH = path.join(os.tmpdir(), "programs");
const checkFor = (cwd, more) => planCommands({ cwd, bash: true, env: { PATH }, ...more, hooks: () => more?.hooks ?? [] })();

test("on Windows plan mode runs no command", () => {
  const check = (platform) => planCommands({ cwd: os.tmpdir(), bash: true, hooks: () => [], env: { PATH: "/usr/bin" }, platform })();
  assert.equal(check("win32"), undefined);
  assert.equal(typeof check("linux"), "function");
});

test("a hook that guards what is read counts while it is on", () => {
  const guard = { source: "user", event: "PreToolUse", matcher: "read", command: "x" };
  const check = (hook) => planCommands({ cwd: os.tmpdir(), bash: true, hooks: () => [hook], env: { PATH: "/usr/bin" }, platform: "linux" })();
  assert.equal(check(guard), undefined);
  assert.equal(typeof check({ ...guard, enabled: false }), "function");
  // Claude Code's never run here, and their regular expressions come from the repository: this one would take minutes.
  assert.equal(typeof check({ ...guard, source: "claude" }), "function");
  assert.equal(typeof check({ ...guard, source: "claude", matcher: "(?:(?:.?){12}){20}!" }), "function");
});

test("the hooks count as they are when the check is asked for", () => {
  let hooks = [];
  const check = planCommands({ cwd: os.tmpdir(), bash: true, hooks: () => hooks, env: { PATH: "/usr/bin" }, platform: "linux" });
  assert.equal(typeof check(), "function");
  hooks = [{ source: "user", event: "PreToolUse", matcher: "read", command: "x" }];
  assert.equal(check(), undefined);
});

describe("plan mode's commands", elsewhere, () => {
  test("a command runs when each path in it stays in the working directory, links and all", (t) => {
    const runs = checkFor(project(t));
    for (const command of [
      "ls",
      "cat a.txt",
      "cat near/b.txt",
      "ls -R near src",
      "cat src/*.txt",
      "cat near/*.txt | wc -l",
      "cat missing",
      "ls dangling",
    ])
      assert.equal(runs(command), true, command);
    for (const command of [
      "cat far/c.txt",
      "ls far",
      "grep -r x far",
      "ls && cat far/c.txt",
      "cat mixed/*",
      "ls ./*",
      "cat 'far'/c.txt",
      "ls src/../far",
      "rm a.txt",
      "",
    ])
      assert.equal(runs(command), false, command);
    assert.equal(runs("cat -- far/c.txt"), false);
    assert.equal(runs("find . -name 'far*'"), true, "a quoted pattern is no path");
  });

  test("none outside bash, and none when a hook sees what is read, but no command", (t) => {
    const cwd = project(t);
    assert.equal(checkFor(cwd, { bash: false }), undefined);
    const hook = (matcher, event = "PreToolUse") => checkFor(cwd, { hooks: [{ event, matcher, command: "x" }] });
    for (const matcher of ["read", "edit|read", "grep", "rea[d]", "read|gr.p*", "(?!shell).*"]) assert.equal(hook(matcher), undefined, matcher);
    for (const matcher of [undefined, "*", ".*", "shell", "read|shell", "edit|write", "mcp__x__read"])
      assert.equal(hook(matcher)?.("ls"), true, matcher);
    assert.equal(hook("read", "PostToolUse")("ls"), true);
    const projects = (matcher) => checkFor(cwd, { hooks: [{ source: "project", event: "PreToolUse", matcher, command: "x" }] });
    for (const matcher of ["read", "mcp__.*"]) assert.equal(projects(matcher), undefined, `the project's ${matcher}, which is not run`);
    for (const matcher of ["*", ".*", "read|shell", "edit|write"]) assert.equal(projects(matcher)?.("ls"), true, `the project's ${matcher}`);
  });

  test("rg and grep do not run when a variable adds options to them", (t) => {
    const cwd = project(t);
    for (const env of [{ RIPGREP_CONFIG_PATH: "x" }, { GREP_OPTIONS: "-R" }])
      assert.deepEqual(["rg x", "ls | grep x", "ls"].map(checkFor(cwd, { env: { PATH, ...env } })), [false, false, true]);
  });
});

describe("plan mode's commands and PATH", elsewhere, () => {
  const withPath = (cwd, ...entries) => checkFor(cwd, { env: { PATH: [PATH, ...entries].join(path.delimiter) } });

  test("a program that the project has on PATH does not run, the others do", (t) => {
    const cwd = project(t);
    fs.mkdirSync(path.join(cwd, ".git"));
    fs.mkdirSync(path.join(cwd, "bin"));
    fs.writeFileSync(path.join(cwd, "bin", "rg"), "x");
    fs.writeFileSync(path.join(cwd, "bin", "head"), "x");
    const run = (check) => ["rg x", "ls | head", "ls"].map((command) => check(command));
    assert.deepEqual(run(withPath(cwd)), [true, true, true]);
    assert.deepEqual(run(withPath(cwd, path.join(cwd, "bin"))), [false, false, true]);
    assert.deepEqual(run(withPath(path.join(cwd, "src"), path.join(cwd, "bin"))), [false, false, true], "from a folder of the repository");
    const link = path.join(path.dirname(cwd), "link");
    fs.symlinkSync(path.join(cwd, "bin"), link);
    assert.deepEqual(run(withPath(cwd, link)), [false, false, true], "through a link");
  });

  test("a node_modules/.bin above the working directory is the project's too, another is not", (t) => {
    const cwd = project(t);
    const bin = (dir) => {
      const folder = path.join(dir, "node_modules", ".bin");
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, "rg"), "x");
      return folder;
    };
    const runs = (folder) => withPath(cwd, folder)("rg x");
    assert.equal(runs(bin(path.dirname(cwd))), false);
    assert.equal(runs(bin(path.join(path.dirname(cwd), "other"))), true);
  });

  test("no command runs with a relative entry in PATH, or without PATH", (t) => {
    const cwd = project(t);
    for (const entry of [".", "node_modules/.bin", "~/bin"]) assert.equal(withPath(cwd, entry), undefined, entry);
    assert.equal(checkFor(cwd, { env: {} }), undefined);
    assert.equal(withPath(cwd, ""), undefined, "an empty entry, which is the working directory");
  });
});

describe("staysInside()", elsewhere, () => {
  test("follows links by their text, one after another", (t) => {
    const cwd = project(t);
    fs.symlinkSync(path.join(cwd, "near"), path.join(cwd, "twice"));
    fs.symlinkSync(path.join(cwd, "loop"), path.join(cwd, "loop"));
    fs.symlinkSync(path.join(cwd, "far", "x"), path.join(cwd, "through"));
    const all = {
      "twice/b.txt": true,
      "near/../a.txt": true,
      "near/deep/../../a.txt": true,
      loop: false,
      through: false,
      "../work/a.txt": false,
      [cwd]: false,
    };
    for (const [p, stays] of Object.entries(all)) assert.equal(staysInside(cwd, p), stays, p);
  });

  test("a link with a full path goes up from where the links in it lead", (t) => {
    const cwd = project(t);
    fs.symlinkSync(path.join(cwd, "..", "other"), path.join(cwd, "out"));
    fs.symlinkSync(`${cwd}/far/../other/c.txt`, path.join(cwd, "sly"));
    fs.symlinkSync(`${cwd}/near/../a.txt`, path.join(cwd, "fair"));
    fs.symlinkSync(`${cwd}-more/c.txt`, path.join(cwd, "beside"));
    assert.deepEqual(
      ["out", "sly", "fair", "beside"].map((p) => staysInside(cwd, p)),
      [false, false, true, false],
    );
  });

  test("a pattern finds a link whatever its name is written in", (t) => {
    const cwd = project(t);
    const link = (name) => fs.symlinkSync("../other/c.txt", path.join(cwd, name));
    link("ΑΣx");
    link("e\u0301x"); // é as two characters
    const runs = checkFor(cwd);
    for (const command of ["cat ΑΣ*", "cat \u00e9*"]) assert.equal(runs(command), false, command);
    assert.equal(runs("cat a*"), true);
    if (process.platform !== "linux") return; // macOS takes no such name
    fs.symlinkSync("../other/c.txt", Buffer.concat([Buffer.from(`${cwd}/a`), Buffer.from([0xff])]));
    assert.equal(runs("cat a*"), false);
  });

  test("grep -r runs on Linux alone: BSD's may follow links", (t) => {
    const cwd = project(t);
    const runs = (platform, command) => checkFor(cwd, { platform })(command);
    for (const command of ["grep -r x src", "grep -nr x src", "grep --recursive x src"])
      assert.deepEqual([runs("linux", command), runs("darwin", command)], [true, false], command);
    for (const command of ["grep -n r src/b.txt", "ls -r src"]) assert.equal(runs("darwin", command), true, command);
  });

  test("a way up from a folder that is not there is not followed", (t) => {
    assert.equal(staysInside(project(t), "gone/../far"), false);
  });

  test("contentStaysInside(): what a pattern may stand for in a folder", (t) => {
    const cwd = project(t);
    const all = { "src/": true, "mixed/": false, "mixed/x": true, "mixed/F": false, "missing/": true, "a.txt/": true, "./f": false, "./s": true };
    for (const [p, stays] of Object.entries(all)) assert.equal(contentStaysInside(cwd, ...p.split("/")), stays, p);
    const runs = checkFor(cwd);
    for (const command of ["cat s*/b.txt", "cat far/*", "cat f*"]) assert.equal(runs(command), false, command);
    assert.equal(runs("cat mixed/x*"), true);
  });

  test("a link to another machine is not followed", (t) => {
    const cwd = project(t);
    const target = "//host.invalid/share";
    t.mock.method(fs, "lstatSync", (p) => ({ isSymbolicLink: () => p === path.join(cwd, "net"), isFile: () => false, isDirectory: () => true }));
    t.mock.method(fs, "readlinkSync", () => target);
    assert.equal(staysInside(cwd, "net/a"), false);
    assert.equal(staysInside(cwd, "src/a"), true);
  });

  test("relative links and links to files", (t) => {
    const cwd = project(t);
    fs.symlinkSync("../a.txt", path.join(cwd, "src", "up"));
    fs.symlinkSync("../../other/c.txt", path.join(cwd, "src", "out"));
    assert.deepEqual([staysInside(cwd, "near/up"), staysInside(cwd, "src/out")], [true, false]);
  });
});
