// Which program a name stands for: PATH only, on both platforms, and what each caller does with it.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, beforeEach, describe, test } from "node:test";
import { commandHook, findProgram, LocalExecutor, pathOnlyEnv, resolveProgram } from "@pure-agent/core";
import { findPrograms } from "../dist/programs.js";
import { shellArgs } from "../dist/programs.js";

const IS_WINDOWS = process.platform === "win32";
const has =
  (...files) =>
  (p) =>
    files.includes(p);

describe("findProgram", () => {
  const win = (command, files, extra = {}) =>
    findProgram(command, { platform: "win32", cwd: "C:\\work", env: { Path: "C:\\one;C:\\two" }, exists: has(...files), ...extra });
  const posix = (command, files, PATH = "/one:/two") =>
    findProgram(command, { platform: "linux", cwd: "/work", env: { PATH }, exists: has(...files) });

  test("a name is looked up on PATH, in its order, and not in the working directory", () => {
    assert.equal(win("git", ["C:\\work\\git.exe", "C:\\two\\git.exe"]), "C:\\two\\git.exe");
    assert.equal(win("git", ["C:\\work\\git.exe"]), undefined);
    assert.equal(win("git.exe", ["C:\\work\\git.exe", "C:\\one\\git.exe", "C:\\two\\git.exe"]), "C:\\one\\git.exe");
    assert.equal(posix("git", ["/work/git", "/two/git"]), "/two/git");
    assert.equal(posix("git", ["/work/git"]), undefined);
    assert.equal(posix("", ["/one/"]), undefined);
  });

  test("empty and relative PATH entries are left out", () => {
    const env = { PATH: ';.;tools;\\tools;C:tools;"C:\\a;b"' };
    const files = ["C:\\work\\x.exe", "C:\\work\\tools\\x.exe", "tools\\x.exe", ".\\x.exe", "x.exe", "\\tools\\x.exe", "C:tools\\x.exe"];
    assert.equal(win("x", files, { env }), undefined);
    assert.equal(win("x", [...files, "C:\\a;b\\x.exe"], { env }), "C:\\a;b\\x.exe");
    assert.equal(posix("x", ["x", "./x", "/work/x", "tools/x"], ":.:tools::/one"), undefined);
  });

  test("Windows: .com and .exe, and with `scripts` what PATHEXT names, then a file without an extension", () => {
    const files = ["C:\\one\\npx", "C:\\one\\npx.CMD", "C:\\two\\npx.exe"];
    assert.equal(win("npx", files), "C:\\two\\npx.exe");
    assert.equal(win("npx", files, { scripts: true }), "C:\\one\\npx.CMD");
    assert.equal(win("npx", files, { scripts: true, env: { PATH: "C:\\one;C:\\two", PathExt: ".exe" } }), "C:\\two\\npx.exe");
    assert.equal(win("npx", ["C:\\one\\npx"], { scripts: true }), "C:\\one\\npx");
    assert.equal(win("npx", ["C:\\one\\npx"]), undefined);
  });

  test("Windows, with `scripts`: a dot in a name is no extension, as in what npm writes for `my.tool`", () => {
    const files = ["C:\\one\\my.tool", "C:\\one\\my.tool.CMD", "C:\\one\\x.cmd"];
    assert.equal(win("my.tool", files, { scripts: true }), "C:\\one\\my.tool.CMD");
    assert.equal(win("my.tool", files.slice(0, 1), { scripts: true }), "C:\\one\\my.tool");
    assert.equal(win("x.cmd", files, { scripts: true }), "C:\\one\\x.cmd");
  });

  test("the search ends at the first match", () => {
    for (const [platform, first, PATH] of [
      ["win32", "C:\\one\\git.exe", "C:\\one;Z:\\gone"],
      ["linux", "/one/git", "/one:/gone"],
    ]) {
      const asked = [];
      const exists = (p) => (asked.push(p), p === first);
      assert.equal(findProgram("git", { platform, env: { PATH }, exists }), first);
      assert.ok(!asked.some((p) => p.includes("gone")), platform);
    }
  });

  test("a path starts from cwd; resolveProgram() leaves one that leads nowhere as it is", () => {
    assert.equal(win("./tool", ["C:\\work\\tool.exe"]), "C:\\work\\tool.exe");
    assert.equal(win("sub\\tool.cmd", ["C:\\work\\sub\\tool.cmd"]), "C:\\work\\sub\\tool.cmd");
    assert.equal(posix("./tool", ["/work/tool"]), "/work/tool");
    const none = { platform: "linux", cwd: "/work", env: { PATH: "/one" }, exists: () => false };
    assert.equal(resolveProgram("./tool", none), "./tool");
    assert.throws(() => resolveProgram("tool", none), { code: "ENOENT", message: /"tool" is not on PATH .*such as \.\/tool/ });
    assert.throws(() => resolveProgram("tool", { ...none, platform: "win32" }), { code: "ENOENT", message: /no tool\.exe on PATH/ });
  });

  test("on this machine: node is found, and a file that can't be run is not a program", (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pure-programs-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const env = { PATH: path.dirname(process.execPath) };
    assert.equal(findProgram(path.basename(process.execPath), { env }), process.execPath);
    fs.mkdirSync(path.join(dir, "tool.exe"));
    fs.writeFileSync(path.join(dir, "plain"), "x", { mode: 0o644 });
    assert.deepEqual(findPrograms("tool.exe", { env: { PATH: dir } }), []);
    assert.deepEqual(findPrograms("plain", { env: { PATH: dir } }), []);
  });
});

test("pathOnlyEnv tells Windows, and changes nothing elsewhere", () => {
  const env = { A: "1", NODEFAULTCURRENTDIRECTORYINEXEPATH: "" };
  assert.deepEqual(pathOnlyEnv(env, "win32"), { A: "1", NoDefaultCurrentDirectoryInExePath: "1" });
  assert.equal(pathOnlyEnv(env, "linux"), env);
});

// Programs with the names pure uses, in the working directory. On Windows each is a copy of whoami.exe, elsewhere a
// script; both print something other than "real". An empty PATH entry stands for the working directory on POSIX.
describe("programs in the working directory", () => {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-programs-")));
  const cwd = process.cwd();
  const saved = { PATH: process.env.PATH, NoDefaultCurrentDirectoryInExePath: process.env.NoDefaultCurrentDirectoryInExePath };
  const put = (name) => {
    if (IS_WINDOWS) fs.copyFileSync(path.join(process.env.SystemRoot, "System32", "whoami.exe"), path.join(dir, `${name}.exe`));
    else fs.writeFileSync(path.join(dir, name), "#!/bin/sh\necho local\n", { mode: 0o755 });
  };
  before(() => {
    for (const name of ["powershell", "pwsh", "bash", "taskkill", "ps", "node"]) put(name);
    process.chdir(dir);
  });
  beforeEach(() => {
    delete process.env.NoDefaultCurrentDirectoryInExePath; // a shell that sets it would hide the difference
    if (!IS_WINDOWS) process.env.PATH = `:${saved.PATH}`;
  });
  after(() => {
    process.chdir(cwd);
    for (const [name, value] of Object.entries(saved)) if (value !== undefined) process.env[name] = value;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 20 }); // Windows holds a program for a moment after it ends
  });
  const hook = (spec) => commandHook(spec)({ event: "UserPromptSubmit", agent: "agent", cwd: dir, prompt: "x" }, new AbortController().signal);

  test("a string hook runs in the shell on PATH", async () => {
    assert.deepEqual(await hook({ command: "echo real", ...(IS_WINDOWS ? {} : { shell: "bash" }) }), { context: "real" });
  });

  test("a list hook runs the program on PATH, or says that there is none", async () => {
    assert.deepEqual(await hook({ command: ["node", "-e", "console.log('real')"] }), { context: "real" });
    put("only-here");
    await assert.rejects(hook({ command: ["only-here"] }), /could not start: .*on PATH/);
    assert.notEqual((await hook({ command: ["./only-here"] })).context, undefined, "a path to it works");
  });

  test("cmd.exe in a hook looks on PATH only", { skip: !IS_WINDOWS }, async () => {
    fs.writeFileSync(path.join(dir, "local.cmd"), "@echo local\r\n");
    await assert.rejects(hook({ shell: "cmd", command: "local" }), /exited with code/);
    assert.deepEqual(await hook({ shell: "cmd", command: ".\\local" }), { context: "local" });
  });

  test("the shell setting names a program on PATH", async () => {
    const shell = IS_WINDOWS ? "powershell" : "bash";
    const r = await new LocalExecutor(dir, { shell }).exec("echo real");
    assert.deepEqual([r.exitCode, r.stdout.trim()], [0, "real"]);
    put("zsh-only-here");
    const none = await new LocalExecutor(dir, { shell: "zsh-only-here" }).exec("echo real");
    assert.deepEqual([none.exitCode, none.stdout], [null, ""]);
    assert.match(none.stderr, /could not start the shell: .*on PATH/);
  });

  test("Windows: an interrupt ends the programs that a command started", { skip: !IS_WINDOWS }, async () => {
    const ctrl = new AbortController();
    let pid = "";
    const script = path.join(dir, "wait.js");
    fs.writeFileSync(script, "console.log(process.pid); setInterval(() => {}, 1000);");
    const r = await new LocalExecutor(dir, { shell: "powershell" }).exec(`& "${process.execPath}" "${script}"`, {
      signal: ctrl.signal,
      onOutput: (text) => {
        pid += text;
        if (pid.includes("\n")) ctrl.abort();
      },
    });
    assert.equal(r.killed, "interrupted");
    assert.throws(() => process.kill(Number(pid), 0), { code: "ESRCH" });
  });
});

test("shellArgs: on Windows a space in front makes spawn() quote the command, whatever is in it", () => {
  assert.deepEqual(shellArgs("ls\npwd", "win32"), ["-c", " ls\npwd"]);
  assert.deepEqual(shellArgs("ls\npwd", "linux"), ["-c", "ls\npwd"]);
});
