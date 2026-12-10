// LocalExecutor: exit codes, the shell's environment, listing links, writing through dangling links (#6).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { LocalExecutor, ToolError, glob, ls, write } from "@pure-agent/core";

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
const code = async (command) => (await exec.exec(command)).exitCode;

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

  test("bash exit codes come through", { skip: IS_WINDOWS }, async () => {
    assert.equal(await code("exit 5"), 5);
  });
});

describe("shell environment", () => {
  const names = { PURE_TEST_API_KEY: "dummy-key", PURE_TEST_TOKEN: "dummy-token", ANTHROPIC_PURE_TEST: "dummy-anth", PURE_TEST_PLAIN: "visible" };
  Object.assign(process.env, names);
  after(() => Object.keys(names).forEach((n) => delete process.env[n]));
  const show = async (e) => {
    const vars = Object.keys(names);
    const cmd = IS_WINDOWS ? `Write-Output "${vars.map((v) => `[$env:${v}]`).join("")}"` : `echo "${vars.map((v) => `[$${v}]`).join("")}"`;
    return (await e.exec(cmd)).stdout.trim();
  };

  test("credential-like variables are kept from the shell; others pass", async () => {
    assert.equal(await show(exec), "[][][][visible]");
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
