// A command reaches bash as it is written (bash-command.ts).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { commandHook, LocalExecutor } from "@pure-agent/core";
import { bashCommand } from "../dist/bash-command.js";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pure-bash-"));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const exec = new LocalExecutor(dir);
const skip = exec.shell !== "bash";
const lines = (r) => r.stdout.split("\n").filter(Boolean);

test("bash gets quotes, backslashes and line breaks as they are written", { skip }, async () => {
  assert.equal(lines(await exec.exec("echo\npwd")).length, 1, "the second line runs");
  assert.equal((await exec.exec("echo';'pwd")).exitCode, 127);
  assert.deepEqual(lines(await exec.exec(String.raw`echo a \\\; echo b`)), [String.raw`a \; echo b`]);
  assert.deepEqual(lines(await exec.exec(String.raw`printf '%s\n' 'C:\\a\b' "é" *.none`)), [String.raw`C:\\a\b`, "é", "*.none"]);
  assert.equal((await exec.exec("exit\t3 # a comment")).exitCode, 3);
  assert.equal((await exec.exec("")).exitCode, 0);
});

test("bash gets a long command whole", { skip }, async () => {
  const text = String.raw`a "b" \\ `.repeat(6000);
  const r = await exec.exec(`cat > long.txt <<'E'\n${text}\nE\nexit 4`);
  assert.equal(r.exitCode, 4);
  assert.equal(fs.readFileSync(path.join(dir, "long.txt"), "utf8"), `${text}\n`);
});

test("the variable that carries a command is not left in its environment", { skip }, async () => {
  assert.deepEqual(lines(await exec.exec('echo "${PURE_COMMAND-none}"; env | grep -c ^PURE_COMMAND')), ["none", "0"]);
});

test("a shell that does not get its command fails", { skip }, () => {
  const { args } = bashCommand("exit 0", "bash.exe", "win32");
  const r = spawnSync(exec.shellPath, args, { encoding: "utf8", windowsHide: true });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /the shell did not get its command/);
});

test("only a bash or sh of Windows itself gets the command by a variable", () => {
  const byVariable = (program, platform) => Object.keys(bashCommand("ls", program, platform).env).length > 0;
  assert.equal(byVariable(String.raw`C:\Program Files\Git\bin\bash.exe`, "win32"), true);
  assert.equal(byVariable(String.raw`C:\Windows\System32\bash.exe`, "win32"), false, "WSL gets no variables");
  assert.equal(byVariable(String.raw`C:\tools\fish.exe`, "win32"), false);
  assert.deepEqual(bashCommand("ls", "/bin/bash", "linux"), { args: ["-c", "ls"], env: {} });
});

test("a hook with bash gets its command as it is written", { skip }, async () => {
  // The hook takes the first bash on PATH.
  const env = { PATH: `${path.dirname(exec.shellPath)}${path.delimiter}${process.env.PATH}` };
  const run = commandHook({ command: String.raw`echo a \\\; echo b`, shell: "bash", env });
  const out = await run({ event: "UserPromptSubmit", agent: "agent", cwd: dir, prompt: "x" }, new AbortController().signal);
  assert.deepEqual(out, { context: String.raw`a \; echo b` });
});
