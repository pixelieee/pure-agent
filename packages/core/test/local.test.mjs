// LocalExecutor: exit codes, the shell's environment, listing links, writing through dangling links (#6).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { Agent, LocalExecutor, ToolError, findShell, glob, ls, shell, write } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";

const IS_WINDOWS = process.platform === "win32";
const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-local-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const exec = new LocalExecutor(dir);
const ctx = { exec, signal: new AbortController().signal, agent: "test", emit() {}, attach: () => () => {} };
const at = (...p) => path.join(dir, ...p);
/** A directory link: a junction on Windows (no privileges needed), a "dir" symlink elsewhere. */
function dirLink(t, target, where) {
  fs.symlinkSync(target, where, IS_WINDOWS ? "junction" : "dir");
  t.after(() => fs.rmSync(where, { force: true }));
}
const ps = exec.shell === "PowerShell";
// Windows PowerShell, chosen explicitly: its exit-code handling is tested whichever shell the machine has.
const powershell = IS_WINDOWS ? new LocalExecutor(dir, { shell: "powershell.exe" }) : undefined;
const code = async (command, e = powershell) => (await e.exec(command)).exitCode;

test("bash gets a command without a space as it is written", { skip: ps }, async () => {
  assert.equal((await exec.exec("echo\npwd")).stdout.split("\n").filter(Boolean).length, 1, "the second line runs");
  assert.equal((await exec.exec("echo';'pwd")).exitCode, 127, "quotes stay");
  assert.equal((await exec.exec("cat<<E\nhi\nE")).stdout, "hi\n");
  assert.equal((await exec.exec("exit\t3")).exitCode, 3);
});

describe("exit codes", () => {
  test("a native command's exit code comes through", { skip: !IS_WINDOWS }, async () => {
    assert.equal(await code("cmd /c exit 5"), 5);
    assert.equal(await code("cmd /c exit 5 # a trailing comment"), 5);
    assert.equal(await code("cmd /c exit 0\ncmd /c exit 7\n"), 7);
    assert.equal(await code("cmd /c exit 0"), 0);
    // Unchanged: success after a failure, a failing cmdlet, a cleared $LASTEXITCODE, the command's own exit.
    assert.equal(await code("cmd /c exit 5; Write-Output ok"), 0);
    assert.equal(await code("Get-Item -LiteralPath nothing-here-xyz"), 1);
    assert.equal(await code("cmd /c exit 0; $LASTEXITCODE = $null; Get-Item -LiteralPath nothing-here-xyz"), 1);
    assert.equal(await code("exit 9"), 9);
  });

  test("output printed before a failure is kept", { skip: !IS_WINDOWS }, async () => {
    fs.mkdirSync(at("listing"), { recursive: true });
    fs.writeFileSync(at("listing", "listed.txt"), "x\n");
    let r = await powershell.exec("Get-ChildItem listing | Select-Object Name,Length; cmd /c exit 4");
    assert.equal(r.exitCode, 4);
    assert.match(r.stdout, /listed\.txt/);
    r = await powershell.exec("[pscustomobject]@{PureCol=42}; Get-Item -LiteralPath nothing-here-xyz");
    assert.equal(r.exitCode, 1);
    assert.match(r.stdout, /PureCol[\s\S]*42/);
  });

  test("an unfinished command is still a parse error", { skip: !IS_WINDOWS }, async () => {
    let r = await powershell.exec("Get-Date |");
    assert.equal(r.exitCode, 1);
    assert.match(r.stderr, /empty pipe element/);
    r = await powershell.exec("$x =");
    assert.equal(r.exitCode, 1);
    assert.match(r.stderr, /value expression/);
  });

  test("bash exit codes come through", { skip: ps }, async () => {
    assert.equal(await code("exit 5", exec), 5);
    assert.equal(await code("false; true", exec), 0);
    assert.equal(await code('node -e "process.exit(7)"', exec), 7);
  });
});

describe("which shell", () => {
  const found = (files, env = {}, onPath) =>
    findShell(
      env,
      "win32",
      () => onPath,
      (p) => files.includes(p),
    );
  const gitBash = "C:\\Program Files\\Git\\bin\\bash.exe";

  test("POSIX: /bin/bash", () => {
    assert.deepEqual(findShell({}, "linux"), { path: "/bin/bash", name: "bash" });
  });

  test("Windows: Git for Windows' bash first, as pi finds it", () => {
    assert.deepEqual(found([gitBash], { ProgramFiles: "C:\\Program Files" }, "C:\\msys64\\usr\\bin\\bash.exe"), { path: gitBash, name: "bash" });
    const user = "C:\\Users\\u\\AppData\\Local\\Programs\\Git\\bin\\bash.exe";
    assert.deepEqual(found([user], { ProgramFiles: "C:\\Program Files", LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local" }), {
      path: user,
      name: "bash",
    });
  });

  test("Windows: then a bash on PATH, but not the WSL launcher", () => {
    assert.deepEqual(found([], {}, "C:\\msys64\\usr\\bin\\bash.exe"), { path: "C:\\msys64\\usr\\bin\\bash.exe", name: "bash" });
    assert.deepEqual(found([], {}, "C:\\Windows\\System32\\bash.exe"), { path: "powershell.exe", name: "PowerShell" });
    const store = "C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe";
    assert.deepEqual(found([], {}, store), { path: "powershell.exe", name: "PowerShell" }, "WSL from the Microsoft Store");
    assert.deepEqual(found([], {}, ["C:\\Windows\\System32\\bash.exe", "C:\\msys64\\usr\\bin\\bash.exe"]), {
      path: "C:\\msys64\\usr\\bin\\bash.exe",
      name: "bash",
    });
  });

  test("Windows: scans env PATH in order, skipping WSL and relative entries, with case-insensitive env keys", () => {
    const msys = "C:\\msys64\\usr\\bin\\bash.exe";
    const wsl = "C:\\Windows\\System32\\bash.exe";
    const customWsl = "D:\\WinNT\\System32\\bash.exe";
    const quotedGit = "C:\\Tools\\Git\\usr\\bin\\bash.exe";
    const exists = (files) => (p) => files.includes(p);
    const pathEnv = { Path: ".;\\Program Files\\Git\\bin;C:\\Windows\\System32;C:\\msys64\\usr\\bin" };
    assert.deepEqual(findShell(pathEnv, "win32", undefined, exists([".\\bash.exe", "\\Program Files\\Git\\bin\\bash.exe", wsl, msys])), {
      path: msys,
      name: "bash",
    });
    const customEnv = { SystemRoot: "D:\\WinNT", PATH: '"C:\\Program Files\\Git\\bin;extra";D:/WinNT/System32;"C:\\Tools\\Git\\usr\\bin"' };
    assert.deepEqual(findShell(customEnv, "win32", undefined, exists([gitBash, customWsl, quotedGit])), { path: quotedGit, name: "bash" });
    assert.deepEqual(findShell({ PROGRAMFILES: "C:\\Program Files" }, "win32", undefined, exists([gitBash])), { path: gitBash, name: "bash" });
  });

  test("Windows: never picks up a bash.exe in the working directory", { skip: !IS_WINDOWS }, () => {
    const decoyDir = fs.mkdtempSync(path.join(os.tmpdir(), "pure-shell-cwd-"));
    const prev = process.cwd();
    try {
      fs.writeFileSync(path.join(decoyDir, "bash.exe"), "decoy");
      process.chdir(decoyDir);
      const result = findShell({ ProgramFiles: path.join(decoyDir, "none"), LOCALAPPDATA: path.join(decoyDir, "none"), PATH: "" }, "win32");
      assert.deepEqual(result, { path: "powershell.exe", name: "PowerShell" });
    } finally {
      process.chdir(prev);
      fs.rmSync(decoyDir, { recursive: true, force: true });
    }
  });

  test("Windows: PowerShell when there is no bash", () => {
    assert.deepEqual(found([]), { path: "powershell.exe", name: "PowerShell" });
  });

  test("an explicit shell is used, trimmed, and named from its program", () => {
    assert.equal(new LocalExecutor(dir, { shell: "pwsh" }).shell, "PowerShell");
    assert.equal(new LocalExecutor(dir, { shell: "C:\\tools\\PowerShell.exe" }).shell, "PowerShell");
    const trimmed = new LocalExecutor(dir, { shell: "  pwsh  " });
    assert.deepEqual([trimmed.shell, trimmed.shellPath], ["PowerShell", "pwsh"]);
    const blank = new LocalExecutor(dir, { shell: "   " });
    assert.deepEqual([blank.shell, blank.shellPath], [exec.shell, exec.shellPath]);
    const bash = new LocalExecutor(dir, { shell: "/usr/local/bin/bash" });
    assert.deepEqual([bash.shell, bash.shellPath], ["bash", "/usr/local/bin/bash"]);
  });

  test("on this machine, commands run in the shell found", async () => {
    const r = await exec.exec(ps ? "Write-Output $PSVersionTable.PSEdition" : "echo $BASH_VERSION");
    assert.equal(r.exitCode, 0);
    assert.notEqual(r.stdout.trim(), "");
  });
});

describe("output", () => {
  test("a multi-byte character split across two writes is decoded whole (#116)", async () => {
    // "€" is E2 82 AC and "中" is E4 B8 AD; each is written in two parts with a pause between them.
    const js =
      "process.stdout.write(Buffer.from([226]));process.stderr.write(Buffer.from([228,184]));" +
      "setTimeout(()=>{process.stdout.write(Buffer.from([130,172]));process.stderr.write(Buffer.from([173]))},150)";
    const r = await exec.exec(`node -e "${js}"`);
    assert.equal(r.exitCode, 0);
    assert.equal(r.stdout, "€");
    assert.equal(r.stderr, "中");
  });
});

describe("shell environment", () => {
  const names = { PURE_TEST_API_KEY: "dummy-key", PURE_TEST_TOKEN: "dummy-token", ANTHROPIC_PURE_TEST: "dummy-anth", PURE_TEST_PLAIN: "visible" };
  // More secret-looking names (all hidden) and lookalikes that aren't secrets (all passed).
  const hidden = ["PGPASSWORD", "NPM_CONFIG__AUTH", "NPM_CONFIG__AUTHTOKEN", "GITHUB_PAT", "PURE_TEST_CREDENTIALS", "PURE_TEST_CONNECTION_STRING"];
  const kept = ["TOKENIZERS_PARALLELISM", "PURE_TEST_TOKEN_URL", "MAX_TOKENS", "GOOGLE_APPLICATION_CREDENTIALS"];
  const saved = Object.fromEntries([...Object.keys(names), ...hidden, ...kept].map((n) => [n, process.env[n]]));
  Object.assign(process.env, names, Object.fromEntries([...hidden, ...kept].map((n) => [n, "dummy"])));
  after(() => {
    for (const [n, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[n];
      else process.env[n] = v;
    }
  });
  const show = async (e, vars = Object.keys(names)) => {
    const cmd =
      e.shell === "PowerShell" ? `Write-Output "${vars.map((v) => `[$env:${v}]`).join("")}"` : `echo "${vars.map((v) => `[$${v}]`).join("")}"`;
    return (await e.exec(cmd)).stdout.trim();
  };

  test("credential-like variables are kept from the shell; others pass", async () => {
    assert.equal(await show(exec), "[][][][visible]");
  });

  test("the rule catches other credential names, and not lookalikes", async () => {
    assert.equal(await show(exec, hidden), "[]".repeat(hidden.length));
    assert.equal(await show(exec, kept), "[dummy]".repeat(kept.length));
  });

  test("passSecrets lets named variables, or all, through", async () => {
    assert.equal(await show(new LocalExecutor(dir, { passSecrets: ["pure_test_api_key"] })), "[dummy-key][][][visible]");
    assert.equal(await show(new LocalExecutor(dir, { passSecrets: true })), "[dummy-key][dummy-token][dummy-anth][visible]");
  });
});

describe("links", () => {
  test("list reports a link to a dir as a dir and a link; glob doesn't list or enter it", async (t) => {
    fs.mkdirSync(at("sub"), { recursive: true });
    fs.writeFileSync(at("sub", "inner.txt"), "x\n");
    dirLink(t, at("sub"), at("linked"));
    dirLink(t, at("missing"), at("ghost"));
    const entries = Object.fromEntries((await exec.list(dir)).map((e) => [e.name, e]));
    assert.deepEqual(entries.linked, { name: "linked", dir: true, symlink: true });
    assert.deepEqual(entries.ghost, { name: "ghost", dir: false, symlink: true });
    assert.deepEqual(entries.sub, { name: "sub", dir: true, symlink: false });
    assert.match(await ls.run({}, ctx), /^linked\/$/m);
    const found = (await glob.run({ pattern: "**/*" }, ctx)).split("\n");
    assert.ok(found.includes("sub/inner.txt"), found.join(", "));
    assert.ok(!found.some((f) => f.startsWith("linked")), found.join(", "));
  });

  test("writing through a dangling dir link inside the working directory is a clear ToolError", async (t) => {
    dirLink(t, at("not-made"), at("drop"));
    for (const p of ["drop/x.txt", "drop/a/b.txt"]) {
      await assert.rejects(write.run({ path: p, content: "x" }, ctx), (err) => {
        assert.ok(err instanceof ToolError, `${err}`);
        assert.match(err.message, /"drop" is a link whose target doesn't exist/);
        return true;
      });
    }
    assert.equal(fs.existsSync(at("not-made")), false);
  });
});

describe("live output", () => {
  // A script that prints, waits, then prints to stderr: run by path, so no shell quoting is involved.
  const script = at("live.js");
  fs.writeFileSync(script, 'console.log("first"); setTimeout(() => console.error("second"), 400);');
  const run = `${ps ? "& " : ""}"${process.execPath}" "${script}"`;
  const joined = (chunks) => chunks.join("").replace(/\r\n/g, "\n");

  test("exec passes stdout and stderr on as they come; the result keeps them apart", async () => {
    const seen = [];
    const start = Date.now();
    const r = await exec.exec(run, { onOutput: (t) => seen.push({ t, at: Date.now() - start }) });
    const took = Date.now() - start;
    assert.equal(joined(seen.map((s) => s.t)), "first\nsecond\n");
    assert.ok(seen[0].at <= took - 300, `the first line came before the end (${seen[0].at} of ${took} ms)`);
    assert.deepEqual([r.exitCode, r.stdout.trim(), r.stderr.trim()], [0, "first", "second"]);
  });

  test("a listener that throws does not fail the command", async () => {
    const r = await exec.exec(run, {
      onOutput: () => {
        throw new Error("display broke");
      },
    });
    assert.deepEqual([r.exitCode, r.stdout.trim()], [0, "first"]);
  });

  test("the shell tool's output goes out as tool_output events of its call, all before its result", async () => {
    const reply = (n) => (n === 1 ? { stop_reason: "tool_use", content: [toolUse("c1", "shell", { command: run })] } : { content: [text("ok")] });
    const agent = new Agent({
      client: fakeClient(reply),
      tools: [shell],
      executor: exec,
    });
    const events = [];
    await agent.run("go", { onEvent: (e) => events.push(e.event) });
    const outputs = events.filter((e) => e.type === "tool_output");
    assert.ok(outputs.length >= 2, "one per chunk at least");
    assert.ok(outputs.every((e) => e.id === "c1"));
    assert.equal(joined(outputs.map((e) => e.delta)), "first\nsecond\n");
    const result = events.findIndex((e) => e.type === "tool_result");
    assert.ok(events.findLastIndex((e) => e.type === "tool_output") < result);
    assert.ok(!agent.log.some((e) => e.type === "tool_output"), "live only: never logged");
  });
});
