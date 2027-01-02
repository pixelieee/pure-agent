// A command that has ended, while a process it left in the background holds its output open.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, test } from "node:test";
import { LocalExecutor } from "@pure-agent/core";

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-run-")));
const exec = new LocalExecutor(dir);
const bash = { skip: exec.shell !== "bash" };
/** The background process connects here, so the test hears from it, and ends it by closing the connection. */
const server = net.createServer();
const sockets = new Set();
server.on("connection", (socket) => sockets.add(socket.on("error", () => {})));
/** Also after a test that failed: a background process that goes on would keep this file from ending. */
const endAll = () => sockets.forEach((socket) => socket.destroy());
before(() => once(server.listen(0, "127.0.0.1"), "listening"));
afterEach(endAll);
after(() => {
  server.close();
  endAll();
  fs.rmSync(dir, { recursive: true, force: true });
});
const script = path.join(dir, "background.cjs");
fs.writeFileSync(
  script,
  `const s = require("node:net").connect(Number(process.argv[2]), "127.0.0.1");
s.on("data", () => process.stdout.write("more\\n", (err) => s.write(err ? "broken" : "printed")));
s.on("close", () => process.exit());`,
);
const background = () => `"${process.execPath}" "${script}" ${server.address().port} &`;

/** One that prints, from the first message on, until that fails or the connection is closed, so the outputs never go quiet. */
const noisyScript = path.join(dir, "noisy.cjs");
fs.writeFileSync(
  noisyScript,
  `const s = require("node:net").connect(Number(process.argv[2]), "127.0.0.1");
process.stdout.on("error", () => process.exit());
s.on("close", () => process.exit());
const print = () => process.stdout.write("tick\\n", () => setTimeout(print, 20));
s.once("data", print);`,
);
const noisy = () => `"${process.execPath}" "${noisyScript}" ${server.address().port}`;

/**
 * Once its shell has ended, a call waits for its outputs to be quiet for 1.5 s, and for 10 s at most. In the test that wait
 * does not end by time, or a background process that is slow to start would change the result. `begun` settles when the
 * wait begins; `quiet` is what would be called at its end.
 */
function holdWait(t) {
  const { setTimeout: real } = globalThis;
  const wait = {};
  wait.begun = new Promise((resolve) => {
    t.mock.method(globalThis, "setTimeout", (fn, ms) => {
      if (ms !== 1_500 && ms !== 10_000) return real(fn, ms);
      if (ms === 1_500) {
        wait.quiet = fn;
        resolve();
      }
      return real(() => {}, 0);
    });
  });
  return wait;
}

test("the call returns with the output, and the process goes on and can still print", bash, async () => {
  const connected = once(server, "connection");
  // From another directory: on Windows a running process keeps the one it was started in.
  const r = await exec.exec(`${background()} echo started; echo oops >&2`, { cwd: os.tmpdir() });
  assert.deepEqual([r.exitCode, r.killed, r.stdout], [0, undefined, "started\n"]);
  assert.match(r.stderr, /^oops\n\(a background process that the command started is still running; .*\)$/);
  const [socket] = await connected;
  socket.write("print");
  const [answer] = await once(socket, "data");
  assert.equal(String(answer), "printed");
});

test("output that comes after the shell has ended is part of the result", bash, async (t) => {
  holdWait(t);
  const r = await exec.exec("echo hi > >(sleep 0.5; cat; echo tail); (sleep 0.5; echo late) &");
  assert.deepEqual([r.exitCode, r.stderr], [0, ""]);
  assert.deepEqual(r.stdout.split("\n").sort(), ["", "hi", "late", "tail"]);
});

test("stopped while a background process still prints: its output is closed, which ends it", bash, async (t) => {
  const connected = once(server, "connection");
  const wait = holdWait(t);
  const ctrl = new AbortController();
  const ran = exec.exec(`${noisy()} & echo started`, {
    signal: ctrl.signal,
    cwd: os.tmpdir(),
    onOutput: (text) => text.includes("tick") && setImmediate(() => ctrl.abort()),
  });
  const [socket] = await connected;
  const ended = new Promise((resolve) => socket.once("close", resolve));
  await wait.begun;
  socket.write("print");
  const r = await ran;
  assert.equal(r.killed, undefined);
  assert.match(r.stdout, /started/);
  assert.match(r.stderr, /which is closed now/);
  await ended;
});

test("a background process that is never quiet holds up the call for 10 seconds at most", bash, async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const connected = once(server, "connection");
  // Each line it prints lets a second pass, which is less than the quiet that the call waits for.
  const ran = exec.exec(`${noisy()} & echo started`, { cwd: os.tmpdir(), onOutput: () => t.mock.timers.tick(1_000) });
  const [socket] = await connected;
  socket.write("print");
  const r = await ran;
  assert.deepEqual([r.exitCode, r.killed], [0, undefined]);
  assert.match(r.stdout, /tick/);
  assert.match(r.stderr, /is still running/);
});

test("a stop while the outputs are being waited for closes them, also when they go quiet just then", bash, async (t) => {
  const connected = once(server, "connection");
  const ctrl = new AbortController();
  const wait = holdWait(t);
  const ran = exec.exec(`${background()} echo started`, { cwd: os.tmpdir(), signal: ctrl.signal });
  await connected;
  await wait.begun;
  ctrl.abort();
  wait.quiet();
  assert.match((await ran).stderr, /which is closed now/);
});

test("a timeout after the command has ended ends the wait, and not the background process", bash, async (t) => {
  const connected = once(server, "connection");
  const { setTimeout: real } = globalThis;
  let timeout;
  const waiting = new Promise((resolve) => {
    t.mock.method(globalThis, "setTimeout", (fn, ms) => {
      if (ms === 1_500) resolve(); // the command has ended, and the wait for quiet begins
      if (ms !== 1_500 && ms !== 54_321) return real(fn, ms);
      if (ms === 54_321) timeout = fn;
      return real(() => {}, 0);
    });
  });
  const ran = exec.exec(`${background()} echo started`, { cwd: os.tmpdir(), timeoutMs: 54_321 });
  const [socket] = await connected;
  await waiting;
  timeout();
  const r = await ran;
  assert.deepEqual([r.exitCode, r.killed, r.stdout], [0, undefined, "started\n"]);
  assert.match(r.stderr, /is still running/);
  socket.write("print");
  const [answer] = await once(socket, "data");
  assert.equal(String(answer), "printed");
});

test("who follows the output reads that line too", bash, async () => {
  let shown = "";
  const r = await exec.exec(`echo one; ${background()}`, { onOutput: (text) => (shown += text) });
  assert.equal(shown, r.stdout + r.stderr);
  assert.match(shown, /is still running/);
  shown = "";
  await exec.exec(`printf one; ${background()}`, { onOutput: (text) => (shown += text) });
  assert.match(shown, /^one\n.*is still running/, "on a line of its own");
});

test("a command that leaves nothing behind says nothing about it", bash, async () => {
  const r = await exec.exec("echo out; echo err >&2; exit 3");
  assert.deepEqual([r.exitCode, r.stdout, r.stderr], [3, "out\n", "err\n"]);
});
