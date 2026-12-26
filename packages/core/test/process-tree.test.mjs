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
import { LocalExecutor, commandHook } from "@pure-agent/core";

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

test("the program ends with this process too", bash, async () => {
  const host = path.join(dir, "host.mjs");
  const core = pathToFileURL(path.resolve(import.meta.dirname, "../dist/index.js")).href;
  fs.writeFileSync(
    host,
    `import { LocalExecutor } from ${JSON.stringify(core)};
process.stdin.once("data", () => process.exit());
new LocalExecutor(import.meta.dirname).exec(${JSON.stringify(command())});`,
  );
  const connected = once(server, "connection");
  const child = spawn(process.execPath, [host], { stdio: ["pipe", "ignore", "inherit"], windowsHide: true });
  const [socket] = await connected;
  const closed = new Promise((resolve) => socket.once("close", resolve));
  child.stdin.write("exit");
  await closed;
});
