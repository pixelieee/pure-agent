// Which commands run in plan mode (modes/plan-commands.ts), and where links lead (common/links.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { staysInside } from "../dist/common/links.js";
import { patternStays } from "../dist/common/patterns.js";
import { planCommands } from "../dist/modes/plan-commands.js";

const WINDOWS = process.platform === "win32";

/** A working directory with files, and links to folders in it and outside. */
function project(t) {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-plan-")));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const cwd = path.join(base, "work");
  for (const dir of ["work/src/deep", "work/mixed", "other"]) fs.mkdirSync(path.join(base, dir), { recursive: true });
  for (const file of ["work/a.txt", "work/src/b.txt", "other/c.txt"]) fs.writeFileSync(path.join(base, file), "x");
  // A junction needs no rights on Windows; elsewhere this is a plain link.
  fs.symlinkSync(path.join(cwd, "src"), path.join(cwd, "near"), "junction");
  fs.symlinkSync(path.join(base, "other"), path.join(cwd, "far"), "junction");
  fs.symlinkSync(path.join(base, "other"), path.join(cwd, "mixed", "far"), "junction");
  fs.symlinkSync(path.join(cwd, "gone"), path.join(cwd, "dangling"), "junction");
  return cwd;
}
const PATH = path.join(os.tmpdir(), "programs");
const checkFor = (cwd, more) => planCommands({ cwd, bash: true, hooks: [], env: { PATH }, ...more });

describe("plan mode's commands", () => {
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
      "grep -rn far .",
      "ls dangling",
    ])
      assert.equal(runs(command), command !== "grep -rn far .", command);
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
    assert.equal(runs("find . -name 'far*'"), !WINDOWS, "a pattern in quotes, which some programs for Windows expand");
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

describe("plan mode's commands and PATH", () => {
  const withPath = (cwd, ...entries) => checkFor(cwd, { env: { PATH: [PATH, ...entries].join(path.delimiter) } });

  test("a program that the project has on PATH does not run, the others do", (t) => {
    const cwd = project(t);
    fs.mkdirSync(path.join(cwd, ".git"));
    fs.mkdirSync(path.join(cwd, "bin"));
    fs.writeFileSync(path.join(cwd, "bin", "rg.exe"), "x");
    fs.writeFileSync(path.join(cwd, "bin", "head"), "x");
    const run = (check) => ["rg x", "ls | head", "ls"].map((command) => check(command));
    assert.deepEqual(run(withPath(cwd)), [true, true, true]);
    assert.deepEqual(run(withPath(cwd, path.join(cwd, "bin"))), [false, false, true]);
    assert.deepEqual(run(withPath(path.join(cwd, "src"), path.join(cwd, "bin"))), [false, false, true], "from a folder of the repository");
    const link = path.join(path.dirname(cwd), "link");
    fs.symlinkSync(path.join(cwd, "bin"), link, "junction");
    assert.deepEqual(run(withPath(cwd, link)), [false, false, true], "through a link");
  });

  test("a node_modules/.bin above the working directory is the project's too, another is not", (t) => {
    const cwd = project(t);
    const bin = (dir) => {
      const folder = path.join(dir, "node_modules", ".bin");
      fs.mkdirSync(folder, { recursive: true });
      fs.writeFileSync(path.join(folder, "rg.exe"), "x");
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
    assert.equal(withPath(cwd, "") !== undefined, WINDOWS, "an empty entry, which Git's bash leaves out");
    if (WINDOWS) for (const Path of ['"bin";C:\\Windows', "/c/x;C:\\Windows"]) assert.equal(checkFor(cwd, { env: { Path } }), undefined, Path);
  });
});

describe("patternStays()", () => {
  test("all that a pattern may stand for is looked at, and nothing else", (t) => {
    const cwd = project(t);
    for (const p of ["src/*", "s*/deep", "s*/*", "mixed/x*", "missing/*", "a.txt/*", "near/*"]) assert.equal(patternStays(cwd, p), true, p);
    for (const p of ["*", "f*", "f*/c.txt", "mixed/*", "mixed/f*", "m*/f*", "[a-z]*"]) assert.equal(patternStays(cwd, p), false, p);
  });

  test("Windows: a pattern in quotes is checked as well", { skip: !WINDOWS }, (t) => {
    const cwd = project(t);
    fs.symlinkSync(path.join(path.dirname(cwd), "other"), path.join(cwd, "my long link"), "junction");
    const runs = checkFor(cwd);
    for (const command of ["grep x 'far/*'", "grep x 'f*'", "grep x 'f*/c.txt'", "grep x 'mixed\\f*'", "grep x 'mylong*'"])
      assert.equal(runs(command), false, command);
    for (const command of ["grep -rn 'src.*(b' src", "grep -rnE 'export .*\\(x' src", "grep x 'src/*'", "find . -name 'b*'"])
      assert.equal(runs(command), true, command);
  });
});

describe("staysInside()", () => {
  test("follows links by their text, one after another", (t) => {
    const cwd = project(t);
    fs.symlinkSync(path.join(cwd, "near"), path.join(cwd, "twice"), "junction");
    fs.symlinkSync(path.join(cwd, "loop"), path.join(cwd, "loop"), "junction");
    fs.symlinkSync(path.join(cwd, "far", "x"), path.join(cwd, "through"), "junction");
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

  test("Windows: a name with an end that Windows leaves out is the file without it", { skip: !WINDOWS }, (t) => {
    const cwd = project(t);
    for (const p of [
      "far./c.txt",
      "far /c.txt",
      "far. ./c.txt",
      "far..",
      "far:x",
      "a.txt.",
      "a.txt::$DATA",
      ".. /other/c.txt",
      "...",
      "src/. /b.txt",
      "gone/.. /far",
    ])
      assert.equal(staysInside(cwd, p), false, p);
    for (const p of ["TODO:", "Done.", "x: y", "missing.", "near/b.txt", "src/../a.txt", "gone/x"]) assert.equal(staysInside(cwd, p), true, p);
    assert.equal(checkFor(cwd)("rg x far."), false);
  });

  test("a way up from a folder that is not there is not followed", (t) => {
    assert.equal(staysInside(project(t), "gone/../far"), false);
  });

  test("Windows: a file that Git Bash reads as a link counts as one", { skip: !WINDOWS }, (t) => {
    const cwd = project(t);
    const files = {
      sys: "!<symlink>\xff\xfe.",
      old: "IntxLNK\x01.",
      "short.lnk": "L",
      "tool.exe": "!<symlink>x",
      "plain.exe": "MZ",
      "both.exe.lnk": "L",
      "src/deep/l": "!<symlink>x",
    };
    for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(cwd, name), text, "latin1");
    for (const p of [
      "sys",
      "sys/c.txt",
      "old",
      "short",
      "short/c.txt",
      "short.lnk",
      "short.lnk/c.txt",
      "short.lnk.",
      "tool",
      "tool.exe",
      "both",
      "both.exe",
      "src/deep/l",
    ])
      assert.equal(staysInside(cwd, p), false, p);
    for (const p of ["plain", "plain.exe", "a.txt", "src/deep"]) assert.equal(staysInside(cwd, p), true, p);
    assert.equal(checkFor(cwd)("cat src/deep/*"), false);
    assert.equal(checkFor(cwd)("cat src/*"), true);
  });

  test("a plain file with more behind it is no path in the folder", (t) => {
    assert.equal(staysInside(project(t), "a.txt/c.txt"), false);
  });

  test("a link whose target goes up behind a name is not followed", (t) => {
    const cwd = project(t);
    t.mock.method(fs, "lstatSync", (p) => ({ isSymbolicLink: () => p === path.join(cwd, "l"), isFile: () => false, isDirectory: () => true }));
    let target;
    t.mock.method(fs, "readlinkSync", () => target); // once: of several, one would stay after the test
    for (const [leads, stays] of [
      ["near/../src", false],
      ["./near/x/../../src", false],
      ["./src", true],
      ["src/deep", true],
    ]) {
      target = leads;
      assert.equal(staysInside(cwd, "l/b.txt"), stays, target);
    }
  });

  test("a link to another machine is not followed", (t) => {
    const cwd = project(t);
    const target = WINDOWS ? "\\\\host.invalid\\share" : "//host.invalid/share";
    t.mock.method(fs, "lstatSync", (p) => ({ isSymbolicLink: () => p === path.join(cwd, "net"), isFile: () => false, isDirectory: () => true }));
    t.mock.method(fs, "readlinkSync", () => target);
    assert.equal(staysInside(cwd, "net/a"), false);
    assert.equal(staysInside(cwd, "src/a"), true);
  });

  test("relative links and links to files", { skip: WINDOWS }, (t) => {
    const cwd = project(t);
    fs.symlinkSync("../a.txt", path.join(cwd, "src", "up"));
    fs.symlinkSync("../../other/c.txt", path.join(cwd, "src", "out"));
    assert.deepEqual([staysInside(cwd, "near/up"), staysInside(cwd, "src/out")], [true, false]);
  });
});
