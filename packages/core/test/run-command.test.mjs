// A command that has ended, while a process it left in the background holds its output open.
import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { LocalExecutor } from "@pure-agent/core";

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-run-")));
const exec = new LocalExecutor(dir);
const bash = { skip: exec.shell !== "bash" };
/** The background process connects here, so the test hears from it, and ends it by closing the connection. */
const server = net.createServer();
before(() => once(server.listen(0, "127.0.0.1"), "listening"));
after(() => {
  server.close();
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
  socket.destroy();
});

test("a command that leaves nothing behind says nothing about it", bash, async () => {
  const r = await exec.exec("echo out; echo err >&2; exit 3");
  assert.deepEqual([r.exitCode, r.stdout, r.stderr], [3, "out\n", "err\n"]);
});
