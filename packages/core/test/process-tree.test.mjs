// Stopping a command ends everything it started. What it started is connected to the test by a socket, so the test sees
// it end; it is never looked for, nor killed, by the test. If it survives, closing the socket ends it.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";
import { Agent, LocalExecutor, commandHook } from "@pure-agent/core";
import { running, runStep, underWay } from "../dist/process-tree.js";
import { fakeClient } from "../../../test/helpers.mjs";

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-tree-")));
const exec = new LocalExecutor(dir);
const bash = { skip: exec.shell !== "bash", timeout: 40_000 };
const sockets = new Set();
const server = net.createServer((s) => {
  sockets.add(s.on("error", () => {}));
  s.resume();
});
before(() => once(server.listen(0, "127.0.0.1"), "listening"));
after(() => {
  for (const s of sockets) s.destroy();
  server.close();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

// A silent program, started the way npm starts one: by a script, itself started by a script.
fs.writeFileSync(
  path.join(dir, "silent.cjs"),
  'require("node:net").connect(Number(process.argv[2]), "127.0.0.1").on("close", () => process.exit()).resume();',
);
fs.writeFileSync(path.join(dir, "inner"), `#!/usr/bin/env bash\n"${process.execPath}" silent.cjs "$1"\n`, { mode: 0o755 });
fs.writeFileSync(path.join(dir, "outer"), '#!/usr/bin/env bash\n./inner "$1"\necho after\n', { mode: 0o755 });
/** One command alone, which bash would run in its own place, or with another after it. */
const alone = () => `./outer ${server.address().port}`;
const command = () => `${alone()}; echo end`;

for (const [what, line] of [
  ["scripts", command],
  ["scripts of a command alone", alone],
])
  test(`an interrupt ends a program that ${what} started`, bash, async () => {
    const ctrl = new AbortController();
    const connected = once(server, "connection");
    const running = exec.exec(line(), { signal: ctrl.signal });
    const [socket] = await connected;
    const closed = new Promise((resolve) => socket.once("close", resolve));
    ctrl.abort();
    assert.equal((await running).killed, "interrupted");
    await closed;
  });

test("a command means the same, however it ends", bash, async () => {
  const says = async (line) => {
    const { exitCode, stdout } = await exec.exec(line);
    return [exitCode, stdout];
  };
  assert.deepEqual(await says("(exit 5)"), [5, ""]);
  assert.deepEqual(await says("cat <<E\nhi\nE"), [0, "hi\n"]);
  assert.deepEqual(await says("echo a # b"), [0, "a\n"]);
  assert.deepEqual(await says("trap 'echo bye' EXIT; false"), [1, "bye\n"]);
  assert.deepEqual(await says("echo one\\"), [0, "one\\\n"]);
  assert.deepEqual(await says("cat <<E\nno end"), [0, "no end\n"]);
  assert.deepEqual(await says('echo "$# [$1]"'), [0, "0 []\n"]);
  assert.match((await exec.exec("nosuchcommand")).stderr, /line 1: nosuchcommand: command not found/);
});

test("an interrupt ends a program that the scripts of a hook started", bash, async () => {
  const ctrl = new AbortController();
  const connected = once(server, "connection");
  const run = commandHook({ command: alone(), shell: "bash" });
  const hook = run({ event: "UserPromptSubmit", agent: "agent", cwd: dir, prompt: "x" }, ctrl.signal);
  const [socket] = await connected;
  const closed = new Promise((resolve) => socket.once("close", resolve));
  ctrl.abort();
  await assert.rejects(hook, /stopped/);
  await closed;
});

test("the program of a hook without a shell does not pass for one", { timeout: 40_000 }, async () => {
  const ctrl = new AbortController();
  const connected = once(server, "connection");
  const run = commandHook({ command: [process.execPath, "silent.cjs", String(server.address().port)] });
  const hook = run({ event: "UserPromptSubmit", agent: "agent", cwd: dir, prompt: "x" }, ctrl.signal);
  await connected;
  assert.deepEqual([...running.values()], [undefined]);
  ctrl.abort();
  await assert.rejects(hook, /stopped/);
});

test("an interrupted run ends when the programs of its hook have ended", bash, async () => {
  const connected = once(server, "connection");
  const hooks = [{ event: "UserPromptSubmit", run: commandHook({ command: alone(), shell: "bash", cwd: dir }) }];
  const ctrl = new AbortController();
  const agent = new Agent({ client: fakeClient(() => assert.fail("no request")), tools: [], hooks, system: "s" });
  const run = agent.run("x", { signal: ctrl.signal });
  const [socket] = await connected;
  const closed = new Promise((resolve) => socket.once("close", resolve));
  ctrl.abort();
  assert.equal((await run).stopReason, "interrupted");
  assert.equal(underWay.size, 0, "nothing is left to end");
  await closed;
});

test("a run that fails ends when the programs of its hook have ended", bash, async () => {
  const connected = once(server, "connection");
  const command = commandHook({ command: alone(), shell: "bash", cwd: dir });
  const ctrl = new AbortController();
  // As with a hook over its time limit: the run goes on at once, while the hook's programs are still being ended.
  const hook = async (input) => {
    command(input, ctrl.signal).catch(() => {});
    await once(ctrl.signal, "abort");
  };
  const hooks = [{ event: "UserPromptSubmit", run: hook }];
  const client = fakeClient(() => {
    throw new Error("refused");
  });
  const run = new Agent({ client, tools: [], hooks, system: "s" }).run("x");
  const [socket] = await connected;
  const closed = new Promise((resolve) => socket.once("close", resolve));
  ctrl.abort();
  await assert.rejects(Promise.resolve(run), /refused/);
  assert.equal(underWay.size, 0, "nothing is left to end");
  await closed;
});

test("a helper that can't be started, or hangs, gives an empty answer", async () => {
  const node = { kind: "look", program: process.execPath };
  assert.equal(await runStep({ ...node, args: ["\0"], ms: 40_000 }), "");
  assert.equal(await runStep({ ...node, args: ["-e", "process.stdin.resume(); setInterval(() => {}, 1e6)"], ms: 100 }), "");
});

for (const [when, exit] of [
  ["", "process.exit();"],
  [", also when it exits while the command is being ended", "ctrl.abort(); exitAfterFirstKill();"],
])
  test(`the program ends with this process too${when}`, bash, async (t) => {
    const host = path.join(dir, "host.mjs");
    const dist = (file) => JSON.stringify(pathToFileURL(path.resolve(import.meta.dirname, "../dist", file)).href);
    fs.writeFileSync(
      host,
      `import { LocalExecutor } from ${dist("index.js")};
import { running, underWay } from ${dist("process-tree.js")};
const ctrl = new AbortController();
function exitAfterFirstKill() {
  // Only Windows looks again after the first kill, and only when the first look had an answer.
  const looks = [...underWay.values()].some((u) => u.step.kind === "look");
  if (!running.size && (looks || !underWay.size)) process.exit();
  setImmediate(exitAfterFirstKill);
}
process.stdin.once("data", () => { ${exit} });
new LocalExecutor(import.meta.dirname).exec(${JSON.stringify(command())}, { signal: ctrl.signal });`,
    );
    const connected = once(server, "connection");
    const child = spawn(process.execPath, [host], { stdio: ["pipe", "ignore", "inherit"], windowsHide: true });
    t.after(() => child.kill()); // a test that failed must not leave it behind
    const [socket] = await connected;
    const closed = new Promise((resolve) => socket.once("close", resolve));
    const exited = once(child, "exit");
    child.stdin.write("exit");
    await Promise.all([closed, exited]);
  });
