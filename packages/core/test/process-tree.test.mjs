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
const command = () => `./outer ${server.address().port}; echo end`;

test("an interrupt ends a program that scripts started", bash, async () => {
  const ctrl = new AbortController();
  const connected = once(server, "connection");
  const running = exec.exec(command(), { signal: ctrl.signal });
  const [socket] = await connected;
  const closed = new Promise((resolve) => socket.once("close", resolve));
  ctrl.abort();
  assert.equal((await running).killed, "interrupted");
  await closed;
});

test("an interrupt ends a program that the scripts of a hook started", bash, async () => {
  const ctrl = new AbortController();
  const connected = once(server, "connection");
  const run = commandHook({ command: command(), shell: "bash" });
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
