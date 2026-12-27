// Two agents that edit one file (file-lock.ts, and the edit tool that uses it).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import fsp from "node:fs/promises";
import path from "node:path";
import { after, describe, test } from "node:test";
import { edit, LocalExecutor, ToolError } from "@pure-agent/core";

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-lock-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const exec = new LocalExecutor(dir);
const core = import.meta.resolve("@pure-agent/core");

/** A file here, and its lock. */
const named = (name) => {
  const file = path.join(dir, name);
  const uid = process.getuid?.();
  const hash = createHash("sha256").update(process.platform === "linux" ? file : file.toLowerCase());
  return [file, path.join(os.tmpdir(), uid === undefined ? "pure-locks" : `pure-locks-${uid}`, hash.digest("hex"))];
};
/** What the lock of a process that has ended says. */
const gone = () => `${spawnSync(process.execPath, ["-e", ""], { windowsHide: true }).pid} x`;

describe("a file that is being changed", () => {
  test("two processes that edit it at the same time lose nothing", async () => {
    fs.writeFileSync(path.join(dir, "f.txt"), `[A]\n[B]\n${"line\n".repeat(2000)}`);
    const script = `import { edit, LocalExecutor } from ${JSON.stringify(core)};
      const [dir, me] = process.argv.slice(1);
      const ctx = { exec: new LocalExecutor(dir), signal: new AbortController().signal };
      for (let i = 0; i < 40; i++) await edit.run({ path: "f.txt", edits: [{ old_text: "[" + me + "]", new_text: "[" + me + "]\\n" + me + i + ";" }] }, ctx);`;
    const run = (me) =>
      new Promise((ok) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", script, dir, me], {
          stdio: ["ignore", "ignore", "pipe"],
          windowsHide: true,
        });
        let err = "";
        child.stderr.on("data", (d) => (err += d));
        child.on("close", (code) => ok(code ? err : ""));
      });
    assert.deepEqual(await Promise.all([run("A"), run("B")]), ["", ""]);
    const text = fs.readFileSync(path.join(dir, "f.txt"), "utf8");
    assert.deepEqual([text.match(/A\d+;/g).length, text.match(/B\d+;/g).length], [40, 40]);
  });

  test("the second waits for the first, whichever name it uses, or until it is interrupted", async () => {
    const file = path.join(dir, "held.txt");
    const release = await exec.lock(file);
    const stop = new AbortController();
    const stopped = exec.lock(file, stop.signal);
    let had = false;
    const second = exec.lock(path.join(dir, "sub", "..", "held.txt")).then((free) => ((had = true), free));
    stop.abort();
    await assert.rejects(stopped, /abort/i);
    await (await exec.lock(path.join(dir, "other.txt")))(); // another file is not held
    assert.equal(had, false);
    await release();
    await (await second)();
  });

  test("a lock whose process is gone does not count", async () => {
    const [file, lock] = named("left.txt");
    const release = await exec.lock(file);
    assert.match(fs.readFileSync(lock, "utf8"), new RegExp(`^${process.pid} `));
    fs.writeFileSync(lock, gone());
    await (await exec.lock(file))();
    assert.equal(fs.existsSync(lock), false);
    await release();
  });

  test("an empty lock counts only while it is new, also after the clock was set back", async () => {
    const [file, lock] = named("empty.txt");
    const signal = AbortSignal.timeout(20_000);
    for (const seconds of [-3, 3600]) {
      fs.writeFileSync(lock, "");
      fs.utimesSync(lock, Date.now() / 1000 + seconds, Date.now() / 1000 + seconds);
      const release = await exec.lock(file, signal);
      assert.match(fs.readFileSync(lock, "utf8"), new RegExp(`^${process.pid} `));
      await release();
    }
  });

  test("a process that is held up before it writes its lock notices that the next one has it", async (t) => {
    const [file, lock] = named("slow.txt");
    const { open } = fsp;
    let next = `${process.pid} of the next one`;
    t.mock.method(fsp, "open", async (...args) => {
      const handle = await open.apply(fsp, args);
      if (next) {
        handle.writeFile = async () => {
          fs.rmSync(lock);
          fs.writeFileSync(lock, next);
          next = undefined;
        };
      }
      return handle;
    });
    const stop = new AbortController();
    const waits = exec.lock(file, stop.signal);
    waits.catch(() => {});
    while (next) await new Promise(setImmediate);
    await new Promise((ok) => fs.stat(lock, ok));
    stop.abort();
    await assert.rejects(waits, /abort/i);
    assert.match(fs.readFileSync(lock, "utf8"), /of the next one/);
    fs.rmSync(lock);
  });

  test("letting go removes only one's own lock", async () => {
    const [file, lock] = named("late.txt");
    const release = await exec.lock(file);
    fs.writeFileSync(lock, `${process.pid} of the next one`);
    await release();
    assert.equal(fs.existsSync(lock), true);
    fs.rmSync(lock);
  });

  test("where the system takes no lock, the change goes on without one", async (t) => {
    const [file, lock] = named("none.txt");
    const signal = AbortSignal.timeout(20_000); // or else it would wait for longer
    const fail = (code) => Object.assign(new Error(code), { code });
    const open = t.mock.method(fsp, "open", async () => {
      throw fail("EPERM");
    });
    await (await exec.lock(file, signal))();
    assert.ok(open.mock.callCount() > 1, "it may be only a lock that is being deleted");
    // A disk that is full once the file is made: nothing is left for the next one to wait for.
    const real = open.mock.original;
    open.mock.mockImplementation(async (...args) => {
      const handle = await real.apply(fsp, args);
      handle.writeFile = async () => {
        throw fail("ENOSPC");
      };
      return handle;
    });
    await (await exec.lock(file, signal))();
    assert.equal(fs.existsSync(lock), false);
  });

  test("an interrupt ends the wait, also while a lock that was left behind can't be removed", async () => {
    const [file, lock] = named("both.txt");
    fs.writeFileSync(file, "x");
    fs.writeFileSync(lock, gone());
    fs.writeFileSync(`${lock}.clear`, "");
    const stop = new AbortController();
    const call = edit.run({ path: "both.txt", edits: [{ old_text: "x", new_text: "y" }] }, { exec, signal: stop.signal });
    setImmediate(() => stop.abort());
    await assert.rejects(call, (err) => err instanceof ToolError && err.message === "Cancelled: the user interrupted.");
    assert.equal(fs.readFileSync(file, "utf8"), "x");
    fs.rmSync(lock);
    fs.rmSync(`${lock}.clear`);
  });
});
