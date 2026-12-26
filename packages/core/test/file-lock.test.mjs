// Two agents that edit one file (file-lock.ts, and the edit tool that uses it).
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { LocalExecutor } from "@pure-agent/core";

const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-lock-")));
after(() => fs.rmSync(dir, { recursive: true, force: true }));
const exec = new LocalExecutor(dir);
const core = import.meta.resolve("@pure-agent/core");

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
    const file = path.join(dir, "left.txt");
    const release = await exec.lock(file);
    const uid = process.getuid?.();
    const name = createHash("sha256").update(process.platform === "linux" ? file : file.toLowerCase());
    const lock = path.join(os.tmpdir(), uid === undefined ? "pure-locks" : `pure-locks-${uid}`, name.digest("hex"));
    assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid));
    const { pid } = spawnSync(process.execPath, ["-e", ""], { windowsHide: true });
    fs.writeFileSync(lock, String(pid));
    await (await exec.lock(file))();
    assert.equal(fs.existsSync(lock), false);
    await release();
  });
});
