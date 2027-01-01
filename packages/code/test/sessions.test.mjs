// Saved sessions: the store under PURE_HOME, the resume list, replaying a log, and `pure -c`.
import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, test } from "node:test";
import { promisify } from "node:util";
import { fromJSONL, toJSONL } from "@pure-agent/core";
import { taskIn } from "../dist/modes/permission-mode.js";
import { newId, projectDir, replay, SessionStore } from "../dist/session/store.js";
import { api, start, tmp, toolThenDone } from "./cli-harness.mjs";

const fresh = () => new SessionStore(tmp(), tmp());
const user = (content) => ({ type: "user", content });
const readText = (file) => fs.readFileSync(file, "utf8");
const listed = (store, key) => store.list().map((meta) => meta[key]);
const texts = (log) => log.filter((e) => e.type === "user").map((e) => e.content);
const answer = (text) => ({
  type: "model_response",
  message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
});
const done = { type: "done", stopReason: "end_turn", turns: 1, result: "", usage: {} };

describe("session store", () => {
  const withStore = (name, run, create = fresh) => test(name, (t) => run(t, create()));
  withStore("a title is the first text of the user's own, or [image] while there is none (#265)", (_t, store) => {
    const picture = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } };
    const note = { type: "text", text: '<notice source="reply">\nYou already replied\n</notice>' };
    const log = [user([picture, ...taskIn("plan", [], true), ...taskIn("plan", [], false)]), answer("a cat")];
    store.save("aaaaaaaa", log, "m", 1);
    assert.equal(store.meta("aaaaaaaa").title, "[image]");
    log.push(user([note, picture, { type: "text", text: "whose  cat?" }]), answer("yours"));
    store.save("aaaaaaaa", log, "m", 1);
    assert.equal(store.meta("aaaaaaaa").title, "whose cat?");
  });
  withStore("save, list newest first, find by number or prefix, load", (t, store) => {
    store.save("20261201-0900-aaaa", [user("first   task\nwith lines"), answer("ok"), done], "openai/m", 1);
    const later = Date.now() + 10000;
    t.mock.method(Date, "now", () => later);
    const second = user(["second", "plan note"].map((text) => ({ type: "text", text })));
    const log = [second, answer("ok"), done, user("more"), { ...user("and this"), steer: true }, done];
    store.save("20261202-0900-bbbb", log, "openai/x", 2);
    store.save("20261203-0900-cccc", [], "openai/m", 3); // an empty conversation is not saved
    const rows = store.list().map((m) => [m.id, m.title, m.turns, m.model]);
    const first = ["20261201-0900-aaaa", "first task with lines", 1, "openai/m"];
    assert.deepEqual(rows, [["20261202-0900-bbbb", "second", 2, "openai/x"], first]);
    assert.deepEqual([store.find("2")?.id, store.find("20261202")?.id, store.find("2026")], [rows[1][0], rows[0][0], undefined]);
    assert.equal(store.load("20261201-0900-aaaa").length, 3);
    if (process.platform !== "win32") assert.equal(fs.statSync(store.file("20261201-0900-aaaa")).mode & 0o777, 0o600);
    fs.writeFileSync(path.join(store.dir, "20261201-0900-aaaa.meta.json"), "{");
    assert.deepEqual(listed(store, "id"), ["20261202-0900-bbbb"]);
    assert.deepEqual(new SessionStore(store.home, path.join(store.cwd, "other")).list(), []);
  });
  test("a save during a task writes the sidecar once; the first save removes old temporary files, not new ones", () => {
    const original = seed([user("a")]);
    const [old, young] = [1, 2].map((i) => path.join(original.dir, `dead0000.jsonl.${i}.tmp`));
    for (const file of [old, young]) fs.writeFileSync(file, "");
    fs.utimesSync(old, new Date(0), new Date(0));
    const store = new SessionStore(original.home, original.cwd);
    const log = store.load("a");
    const before = store.meta("a").updated;
    while (Date.now() === before);
    store.save("a", [...log, answer("ok")], "m", 1, true);
    assert.deepEqual([store.meta("a").updated, store.load("a").length], [before, 2]);
    store.save("a", [...log, answer("ok"), user("b")], "m", 1, true);
    assert.deepEqual([store.meta("a").turns, fs.existsSync(old), fs.existsSync(young)], [2, false, true]);
    // Another session is saved, then this task's next step: this one is the latest.
    store.save("fff00000", [user("other")], "x", 1);
    const latest = store.meta("fff00000").updated;
    while (Date.now() <= latest + 20);
    store.save("a", [...log, answer("ok"), user("b"), answer("ok")], "m", 1, true);
    assert.equal(store.list()[0].id, "a");
  });
  withStore("a save never overwrites a log changed on disk since this store read or wrote it (#113)", (_t, a) => {
    const start = [user("start"), answer("ok"), done];
    const reopen = () => new SessionStore(a.home, a.cwd);
    const b = reopen();
    a.save("abc12345", start, "openai/m", 1);
    for (const store of [a, b]) assert.deepEqual(store.load("abc12345"), start);
    assert.equal(a.save("abc12345", [...start, user("first window"), answer("ok"), done], "openai/m", 1), true);
    assert.deepEqual([b.save("abc12345", start, "unchanged", 1), b.meta("abc12345").model], [true, "openai/m"], "nothing new to lose");
    assert.equal(b.save("abc12345", [...start, user("second window"), answer("ok"), done], "openai/m", 1), false);
    assert.deepEqual(texts(reopen().load("abc12345")), ["start", "first window"]);
    assert.equal(reopen().list()[0].turns, 2, "the sidecar is left alone too");
    assert.equal(a.save("abc12345", [...start, user("first window"), answer("ok"), done, user("more"), done], "openai/m", 1), true);
    const file = a.file("abc12345");
    fs.writeFileSync(file, readText(file).replace('"more"', '"more"'.toUpperCase()));
    assert.equal(a.save("abc12345", start, "openai/m", 1), false);
    // A log this store never read is not overwritten; one that is gone can be written again.
    assert.equal(reopen().save("abc12345", start, "openai/m", 1), false);
    fs.rmSync(file);
    assert.equal(b.save("abc12345", start, "openai/m", 1), true);
  });
  const seed = (log = [user("start")], store = fresh()) => (assert.ok(store.save("a", log, "m", 1)), store);
  const seeded = (name, run) => withStore(name, (t, store) => run(t, store, path.join(store.dir, "a.lock.1"), store.file("a")), seed);
  const once = (t, method, act, index = 0) => t.mock.method(fs, method).mock.mockImplementationOnce(act, index);
  const afterCall = (t, method, act, index) => {
    const fn = fs[method];
    const observe = (result, args) => (act(result, ...args), result);
    once(t, method, (...args) => observe(fn(...args), args), index);
  };
  const afterFlush = (t, method, act, trigger = "fsyncSync") => afterCall(t, trigger, () => once(t, method, act));
  const storeURL = new URL("../dist/session/store.js", import.meta.url).href;
  const races = ["append", "rewrite", "rename", "load", "overlapping load", "chained recovery", "wentOn rollback"];
  for (const race of [...races, "mid-read rollback", "rollback before rescan", "rollback at deadline"]) {
    const [reading, recovery] = [race.endsWith("load") || race.includes("rollback"), race === "chained recovery"];
    seeded(`two processes preserve turns and the name during ${race} (#400)`, async (t, store, lock, file) => {
      const log = [user(race === "rewrite" ? "edited" : "start"), user("A")];
      if (recovery) for (const name of [lock, path.join(store.dir, "a.lock.2")]) fs.writeFileSync(name, dead);
      // The child holds the transaction open until the parent has tried to read or write.
      const script = `import fs from "node:fs"; import { SessionStore } from "${storeURL}";
        const [home, cwd] = process.argv.slice(1), store = new SessionStore(home, cwd); store.load("a");
        const sync = fs.fsyncSync, pause = new Int32Array(new SharedArrayBuffer(4));
        fs.fsyncSync = fd => {
          fs.fsyncSync = sync; fs.writeFileSync(home+"/held", "");
          while (!fs.existsSync(home+"/busy")) Atomics.wait(pause, 0, 0, 5);
          ${reading ? 'throw Object.assign(Error("rollback"), { code: "EIO" })' : "sync(fd)"}
        };
        try { if (!store.save("a", ${JSON.stringify(log)}, "m", 1)) throw Error("conflict"); }
        catch (err) { if (err.message !== "rollback" || err.code !== "EIO") throw err; }`;
      const args = ["--input-type=module", "-e", script, store.home, store.cwd];
      let child;
      const [wait, pause] = [Atomics.wait, new Int32Array(new SharedArrayBuffer(4))];
      const until = (ready) => {
        for (const end = Date.now() + 5000; !ready() && Date.now() < end; ) wait(pause, 0, 0, 5);
        assert.ok(ready());
      };
      const resume = () => fs.writeFileSync(path.join(store.home, "busy"), "");
      const startWriter = (target) => {
        child = promisify(execFile)(process.execPath, args, { windowsHide: true, timeout: 15000 });
        until(() => fs.existsSync(path.join(store.home, "held")));
        assert.deepEqual([target, fs.existsSync(target)], [recovery ? path.join(store.dir, "a.lock.3") : lock, true]);
      };
      const { linkSync, readdirSync } = fs;
      if (race.includes("rollback")) {
        afterCall(t, race === "mid-read rollback" ? "fstatSync" : "readdirSync", () => startWriter(lock));
        afterCall(t, "readFileSync", (bytes) => assert.equal(bytes.toString(), toJSONL(log)));
        once(t, "readdirSync", () => (resume(), until(() => !fs.existsSync(lock)), readdirSync(store.dir)), 1);
      } else {
        if (recovery) once(t, "linkSync", (tmp, target) => (startWriter(target), linkSync(tmp, target)));
        else startWriter(lock);
        t.mock.method(Atomics, "wait", resume, { times: 1 });
      }
      if (race === "overlapping load") once(t, "readdirSync", () => []);
      if (race === "rollback at deadline") {
        expire(t);
        assert.throws(() => store.load("a"), { code: "EBUSY" });
      } else if (race === "wentOn rollback") assert.equal(store.wentOn("a", [user("start")]), false);
      else if (reading) assert.deepEqual([store.load("a"), !!store.seen.get("a").stamp], [[user("start")], true]);
      else if (race === "rename") assert.ok(store.rename("a", "named"));
      else {
        const other = [user("start"), user("B")];
        assert.deepEqual([store.save("a", other, "m", 1), store.save("fork", other, "m", 1), store.load("fork")], [false, true, other]);
      }
      await child;
      const saved = reading ? [user("start")] : log;
      assert.deepEqual([readText(file), store.meta("a").turns], [toJSONL(saved), saved.length]);
      if (race === "rename") assert.equal(store.meta("a").title, "named");
      assert.ok(fs.readdirSync(store.dir).every((name) => /\.(jsonl|meta\.json)$/.test(name)));
    });
  }
  const ns = "/proc/self/ns/pid";
  const host = os.hostname().replace(/\s/g, "_") + (process.platform === "linux" && fs.existsSync(ns) ? ":" + fs.readlinkSync(ns) : "");
  const dead = `${host} ${spawnSync(process.execPath, ["-e", ""], { windowsHide: true }).pid} 1 dead\n`;
  const born = fs.existsSync(ns) ? readText("/proc/self/stat").split(") ").at(-1).split(" ")[19] : Math.floor(performance.timeOrigin);
  const live = `${host} ${process.pid} ${born} cafe\n`;
  seeded("check waits for a locked first line without remembering the log (#400)", (t, store, lock, file) => {
    const reader = new SessionStore(store.home, store.cwd);
    fs.writeFileSync(lock, live);
    fs.writeFileSync(file, "{");
    t.mock.method(Atomics, "wait", () => (fs.writeFileSync(file, toJSONL([user("finished")])), fs.unlinkSync(lock)));
    reader.check("a");
    assert.deepEqual([fs.existsSync(lock), reader.seen.size], [false, 0]);
  });
  const age = (file, text, time = 1) => (fs.writeFileSync(file, text), fs.utimesSync(file, time, time));
  const failWith =
    (code, before) =>
    (...args) => {
      before?.(...args);
      throw Object.assign(Error(code), { code });
    };
  for (const summary of [false, true])
    withStore(`a busy lock aborts ${summary ? "summary publication" : "initial validation"} (#400)`, (t, store) => {
      const busy = failWith("EBUSY", (file) => assert.equal(file, path.join(store.dir, "a.lock.1")));
      if (summary) afterCall(t, "renameSync", () => afterFlush(t, "lstatSync", busy));
      else once(t, "readSync", failWith("EBUSY"));
      assert.throws(() => store.save("a", [user("start")], "m", 1), { code: "EBUSY" });
      assert.deepEqual(fs.readdirSync(store.dir), summary ? ["a.jsonl"] : []);
    });
  seeded("release retries a busy read and the next load finishes an exhausted unlock (#400)", (t, store, lock) => {
    afterCall(t, "linkSync", (_, file) => assert.ok(readText(file).startsWith(`${host} ${process.pid} `)));
    afterFlush(t, "readSync", failWith("EBUSY"), "renameSync");
    assert.deepEqual([store.rename("a", "name"), fs.existsSync(lock)], [true, false]);
    afterCall(t, "renameSync", () => t.mock.method(fs, "rmSync", failWith("EBUSY"), { times: 6 }));
    assert.throws(() => store.rename("a", "again"), { code: "EBUSY" });
    expire(t);
    assert.deepEqual([fs.existsSync(lock), store.load("a"), fs.existsSync(lock)], [true, [user("start")], false]);
  });
  const expire = (t) => t.mock.method(performance, "now", () => performance.now.mock.callCount() * 3000);
  seeded("Linux without procfs keeps a colliding PID lock (#400)", (_t, store, lock) => {
    const setup = `import fs from "node:fs"; import os from "node:os"; Object.defineProperty(process, "platform", {value:"linux"});
      os.hostname = () => "shared"; fs.readlinkSync = () => { throw Error("no procfs") };`;
    const script = `import fs from "node:fs"; import assert from "node:assert/strict"; import { SessionStore } from "${storeURL}";
      const [dir, lock] = process.argv.slice(1), store = Object.assign(new SessionStore(dir, dir), {dir});
      store.withSessionLock("a", false, () => process.stdout.write(fs.readFileSync(lock, "utf8").split(" ")[0]));
      const token = "shared " + process.pid + " 1 cafe\\n"; fs.writeFileSync(lock, token);
      let now = 0; Object.defineProperty(performance, "now", {value: () => now += 6000});
      assert.throws(() => store.rename("a", "collision"), {code:"EBUSY"});
      assert.equal(fs.readFileSync(lock, "utf8"), token); fs.unlinkSync(lock);`;
    const args = ["--import=data:text/javascript," + encodeURIComponent(setup), "--input-type=module", "-e", script, store.dir, lock];
    const probe = () => execFileSync(process.execPath, args, { windowsHide: true, encoding: "utf8" });
    const first = probe();
    assert.match(first, /^shared:unknown-[a-f0-9]{16}$/);
    assert.notEqual(probe(), first);
  });
  seeded("incomplete claims, foreign owners and live lower generations block saves and loads at the deadline (#400)", (t, store, lock) => {
    expire(t);
    t.mock.method(store, "saveLocked", () => assert.fail("live owner"));
    const kill = t.mock.method(process, "kill").mock;
    for (const token of ["", "123", `${host} ${process.pid} cafe\n`, `foreign:${dead}`, live]) {
      age(lock, token);
      if (token === live) age(path.join(store.dir, "a.lock.2"), dead);
      assert.throws(() => store.save("a", [done], "m", 1, true), { code: "EBUSY" });
      if (token.startsWith("foreign:")) assert.equal(kill.callCount(), 0);
      assert.equal(readText(lock), token);
    }
    assert.throws(() => store.load("a"), { code: "EBUSY" });
    fs.unlinkSync(lock);
    assert.deepEqual(store.load("a"), [user("start")]);
  });
  seeded("losing ownership after sampling preserves the new writer's turn and lock (#400)", (t, store, lock) => {
    const replace = (n, _fd, buf) => {
      assert.ok(buf.subarray(0, n).includes('"start"'));
      fs.writeFileSync(lock, live);
      fs.appendFileSync(store.file("a"), toJSONL([user("other")]));
    };
    afterCall(t, "readSync", replace, 1);
    assert.deepEqual([store.save("a", [user("start"), done], "m", 1), readText(lock)], [false, live]);
    expire(t);
    once(t, "readdirSync", () => []); // The live writer appears only on the rescan, with stable bytes.
    assert.throws(() => store.load("a"), { code: "EBUSY" });
    assert.equal(readText(store.file("a")), toJSONL([user("start"), user("other")]));
  });
  seeded("direct claims exclude reentrant rename and recover dead owners and reused PIDs (#400)", (t, store, lock) => {
    t.mock.method(fs, "linkSync", failWith("EPERM"));
    fs.writeFileSync(lock, dead);
    afterCall(t, "fsyncSync", () => assert.throws(() => store.rename("a", "busy"), { code: "EBUSY" }));
    assert.ok(store.save("a", [user("start"), done], "m", 1, true));
    assert.deepEqual(fs.readdirSync(store.dir).sort(), ["a.jsonl", "a.meta.json"]);
    age(lock, `${host} ${process.pid} 1 cafe\n`);
    assert.deepEqual([store.rename("a", "recovered"), fs.existsSync(lock)], [true, false]);
  });
  const partial = failWith("ENOSPC", (fd) => fs.writeSync(fd, "12"));
  const removeFailures = ["closeSync", "writeFileSync", "fstatSync"].map((method) => [method, "rmSync"]);
  for (const [method, cleanup, replaced] of [...removeFailures, ["fstatSync", "lstatSync"], ["fstatSync", "lstatSync", true]])
    seeded(`direct claim after ${method} and ${cleanup} fail: ${replaced ? "keep the new owner" : "recover on save"} (#400)`, (t, store, lock) => {
      t.mock.method(fs, "linkSync", failWith("ENOTSUP"));
      const code = method === "writeFileSync" ? "ENOSPC" : "EIO";
      once(t, method, code === "ENOSPC" ? partial : failWith(code, method === "closeSync" ? fs.closeSync : undefined), 1);
      const busy = failWith("EBUSY", (file) => assert.equal(file, lock));
      const fault = t.mock.method(fs, cleanup, busy, { times: 6 });
      const rename = () => store.rename("a", "x");
      assert.throws(rename, (err) => err.code === code && err.unlockError?.code === "EBUSY");
      if (method === "fstatSync") assert.equal(readText(lock), "");
      assert.equal(fault.mock.calls.filter((call) => call.error?.code === "EBUSY").length, 6);
      expire(t);
      if (replaced) {
        fs.writeFileSync(lock, "new owner");
        assert.throws(() => store.load("a"), { code: "EBUSY" });
        assert.equal(readText(lock), "new owner");
      } else assert.deepEqual([fs.existsSync(lock), store.save("a", [user("start"), done], "m", 1, true), fs.existsSync(lock)], [true, true, false]);
    });
  seeded("a non-regular sidecar is never opened or replaced (#400)", (t, store) => {
    fs.mkdirSync(path.join(store.dir, "b.meta.json"));
    const [opens, resolves] = [t.mock.method(fs, "openSync").mock, t.mock.method(fs.realpathSync, "native").mock];
    assert.equal(store.meta("b"), undefined);
    assert.throws(() => store.writeMeta({ id: "b" }, true, () => true), /not a regular file/);
    assert.deepEqual([opens.callCount(), resolves.callCount()], [0, 0]);
  });
  seeded("a delayed direct writer yields to a higher generation before saving (#400)", (t, store, lock) => {
    const higher = path.join(store.dir, "a.lock.2");
    const publish = () => fs.writeFileSync(higher, live);
    once(t, "linkSync", failWith("ENOTSUP", publish));
    t.mock.method(store, "saveLocked", () => assert.fail("lost lock"));
    expire(t);
    assert.throws(() => store.save("a", [done], "m", 1, true), { code: "EBUSY" });
    assert.deepEqual([fs.existsSync(lock), readText(higher)], [false, live]);
  });
  for (const fault of ["staged write", "direct write", "direct fstat"])
    seeded(`a failed ${fault} preserves the error and leaves no lock (#400)`, (t, store, lock) => {
      const [stat, direct] = [fault === "direct fstat", fault !== "staged write"];
      if (direct) t.mock.method(fs, "linkSync", failWith("ENOTSUP"));
      once(t, stat ? "fstatSync" : "writeFileSync", stat ? failWith("EIO") : partial, Number(direct));
      assert.throws(() => store.rename("a", "x"), { code: stat ? "EIO" : "ENOSPC" });
      assert.ok(!fs.existsSync(lock));
    });
  seeded("a rewrite rejects a pathname replaced during its final read (#400)", (t, store, _lock, file) => {
    const newer = toJSONL([user("start"), user("other")]);
    const replace = () => (fs.renameSync(file, file + ".old"), fs.writeFileSync(file, newer));
    afterCall(t, "fsyncSync", () => afterCall(t, "readFileSync", replace));
    assert.deepEqual([store.save("a", [user("edited")], "m", 1), readText(file)], [false, newer]);
  });
  seeded("a summary rejects a log unlinked during sampling (#400)", (t, store, _lock, file) => {
    afterCall(t, "fsyncSync", () => afterCall(t, "readSync", () => fs.unlinkSync(file)), 1);
    assert.deepEqual([store.save("a", [user("start"), user("next")], "m", 1), fs.existsSync(file), store.meta("a").turns], [false, false, 1]);
  });
  seeded("a detached prefix cannot confirm an unchanged save (#400)", (t, store, _lock, file) => {
    fs.appendFileSync(file, toJSONL([done]));
    afterCall(t, "readSync", () => fs.unlinkSync(file), 1);
    assert.deepEqual([store.save("a", [user("start")], "m", 1), fs.existsSync(file)], [false, false]);
  });
  seeded("a failed rename cannot overwrite a newly linked backup (#400)", (t, store, _lock, file) => {
    const backup = () => fs.linkSync(file, file + ".bak");
    once(t, "renameSync", failWith("EPERM", backup));
    assert.deepEqual([store.save("a", [user("edited")], "m", 1), readText(file + ".bak")], [false, toJSONL([user("start")])]);
  });
  seeded("a hard-linked log is replaced without changing the backup (#400)", (t, store, _lock, file) => {
    fs.linkSync(file, file + ".bak");
    const log = [...store.load("a"), done];
    once(t, "renameSync", failWith("EBUSY"));
    assert.throws(() => store.save("a", log, "m", 1), { code: "EBUSY" });
    assert.deepEqual([seed(log, store).load("a"), readText(file + ".bak")], [log, toJSONL([user("start")])]);
  });
  withStore("rename requires a saved log, even when the summary survives (#400)", (_t, store) => {
    assert.deepEqual([store.rename("a", "missing"), fs.existsSync(store.dir)], [false, false]);
    const before = seed([user("start")], store).meta("a");
    fs.unlinkSync(store.file("a"));
    assert.deepEqual([store.rename("a", "x"), store.meta("a")], [false, before]);
  });
  const logRenames = (t) => {
    const renames = t.mock.method(fs, "renameSync").mock;
    return () => renames.calls.filter(({ arguments: [, to] }) => to.endsWith(".jsonl")).length;
  };
  const { writeSync, readSync, closeSync } = fs;
  const logWrite = (data) => Buffer.isBuffer(data) && data.includes('"type":');
  const longLog = [user("a".repeat(5000) + "first" + "b".repeat(5000))];
  const [before, suffix, extended] = [toJSONL(longLog), JSON.stringify(user("other")), toJSONL([...longLog, done])];
  for (const [change, mutate, expected] of [
    ["append without newline", (file) => fs.appendFileSync(file, suffix), before + suffix],
    ["interior edit", (file) => age(file, before.replace("first", "other")), before.replace("first", "other")],
    ["hard link", (file) => fs.linkSync(file, file + ".bak"), extended],
  ])
    withStore(`preserve a concurrent ${change} during the lock check (#400)`, (t, store) => {
      const file = seed(longLog, store).file("a");
      afterCall(t, "readSync", () => mutate(file), 3); // Lock, head, tail, ownership.
      assert.deepEqual([store.save("a", [...longLog, done], "m", 1), readText(file)], [change === "hard link", expected]);
      if (change === "hard link") assert.equal(readText(file + ".bak"), before);
    });
  seeded("an unchanged summary cannot confirm a step if the log vanishes (#400)", (t, store, _lock, file) => {
    afterCall(t, "readFileSync", (meta) => (assert.equal(JSON.parse(meta).turns, 1), fs.unlinkSync(file)));
    assert.equal(store.save("a", [user("start"), done], "m", 1, true), false);
  });
  seeded("an uncoordinated longer turn just before append stays intact (#400)", (t, store, _lock, file) => {
    const other = [user("start"), user("a longer competing turn")];
    t.mock.method(fs, "writeSync", (fd, data, ...args) => {
      if (logWrite(data) && data.includes('"mine"')) fs.writeFileSync(file, toJSONL(other));
      return writeSync(fd, data, ...args);
    });
    assert.equal(store.save("a", [user("start"), user("mine")], "m", 1), false);
    assert.deepEqual([fromJSONL(readText(file)), store.seen.get("a").events], [[...other, user("mine")], [user("start")]]);
  });
  test("SDK messages append exactly the new bytes, including after resume (#400)", (t) => {
    const [log, renames] = [[user("start")], logRenames(t)];
    let store = seed(log);
    assert.equal(renames(), 1);
    const reads = t.mock.method(fs, "readFileSync").mock;
    const fullReads = () => reads.calls.filter(({ arguments: [f, encoding] }) => (typeof f === "number" ? !encoding : f.endsWith(".jsonl"))).length;
    const [writes, sizes] = [t.mock.method(fs, "writeSync").mock, []];
    for (let i = 0; i < 30; i++) {
      if (i === 15) {
        assert.equal(fullReads(), 0);
        store = new SessionStore(store.home, store.cwd);
        assert.equal(toJSONL(store.load("a")), toJSONL(log));
        reads.resetCalls();
      }
      const step = answer(`step ${i} ${"界".repeat(100)}`);
      Object.assign(step.message, { stop_sequence: undefined, stop_details: undefined });
      sizes.push(Buffer.byteLength(toJSONL([step])));
      log.push(step);
      assert.ok(store.save("a", structuredClone(log), "m", 1, i < 29));
    }
    assert.ok(store.save("a", log, "m", 1, true));
    const appended = writes.calls.filter((c) => logWrite(c.arguments[1])).map((c) => c.result);
    assert.deepEqual([renames(), fullReads(), appended], [1, 0, sizes]);
    assert.equal(readText(store.file("a")), toJSONL(log));
  });
  test("a touch is harmless and load retries an edit in the middle (#400)", (t) => {
    const log = [user("a".repeat(5000)), user("first"), answer("a".repeat(5000))];
    const store = seed(log);
    const file = store.file("a");
    fs.utimesSync(file, 1, 1);
    log.push(done);
    assert.ok(store.save("a", log, "m", 1));
    const edited = toJSONL(log).replace("first", "other");
    afterCall(t, "readFileSync", () => age(file, edited, 2));
    assert.deepEqual([toJSONL(store.load("a")), !!store.seen.get("a").stamp], [edited, true]);
    fs.writeFileSync(file, toJSONL(log));
    assert.deepEqual([store.save("a", [...log, user("next")], "m", 1), readText(file)], [false, toJSONL(log)]);
  });
  test("an in-place edit of the same length is caught even with identical timestamps (#400)", (t) => {
    const log = [user("a".repeat(5000)), answer("old")];
    const store = seed(log);
    const file = store.file("a");
    const stamp = fs.statSync(file, { bigint: true });
    const freeze = (stat) => (stat?.ino === stamp.ino ? stamp : stat);
    for (const stat of [fs.statSync, fs.fstatSync]) t.mock.method(fs, stat.name, (...args) => freeze(stat(...args)));
    for (const word of ["old", "aaa"]) {
      const edited = toJSONL(log).replace(word, "new");
      fs.writeFileSync(file, edited);
      assert.deepEqual([store.save("a", [...log, done], "m", 1), readText(file)], [false, edited]);
    }
  });
  test("a replacement after close counts only if it kept the appended events (#400)", (t) => {
    for (const mode of ["copy", "replace", "edit", "suffix"]) {
      const [store, kept] = [seed(longLog), mode === "copy"];
      const file = store.file("a");
      afterFlush(t, "closeSync", (fd) => {
        closeSync(fd);
        if (mode === "suffix") return fs.appendFileSync(file, "garbage");
        fs.writeFileSync(mode === "edit" ? file : file + ".new", kept ? extended : extended.replace("first", "other"));
        if (mode !== "edit") fs.renameSync(file + ".new", file);
        else fs.utimesSync(file, 1, 1);
      });
      assert.deepEqual([store.save("a", [...longLog, done], "m", 1, true), store.seen.get("a").events.length], [kept, kept ? 2 : 1]);
    }
  });
  test("first publication and rewrites reject an equal-size interior edit (#400)", (t) => {
    t.mock.method(fs, "renameSync", (from, to) => {
      fs.writeFileSync(to, fs.readFileSync(from, "utf8").replace("first", "other"));
      fs.unlinkSync(from);
    });
    for (const store of [fresh(), seed()]) for (const events of [longLog, [...longLog, done]]) assert.equal(store.save("a", events, "m", 1), false);
  });
  for (const method of ["fstatSync", "closeSync", "statSync", "replacement", "summary read"])
    test(`a busy file after ${method} keeps the committed fingerprint (#400)`, (t) => {
      const replace = method === "replacement";
      for (const store of replace ? [fresh(), seed()] : [seed()]) {
        const log = [user(replace ? "rewrite" : "start"), answer("next")];
        if (method === "summary read") {
          assert.ok(store.rename("a", "named"));
          once(t, "readFileSync", failWith("EBUSY"));
        } else if (replace) afterFlush(t, "statSync", failWith("EBUSY"), "renameSync");
        else afterFlush(t, method, failWith("EBUSY", fs[method]));
        assert.throws(() => store.save("a", log, "m", 1, true), { code: "EBUSY" });
        assert.deepEqual(seed([...log, done], store).load("a"), [...log, done]);
        if (method === "summary read") assert.equal(store.meta("a").title, "named");
      }
    });
  seeded("short sample reads continue at the next byte (#400)", (t, store) => {
    t.mock.method(fs, "readSync", (fd, b, offset, len, pos) => readSync(fd, b, offset, Math.min(len, 7), pos));
    assert.ok(store.save("a", [user("start"), done], "m", 1));
  });
  seeded("edits to earlier events, shorter logs and deleted files are rewritten before appending again (#400)", (t, store, _lock, file) => {
    const renames = logRenames(t);
    const save = (log, expected) => assert.deepEqual([store.save("a", log, "m", 1), renames(), readText(file)], [true, expected, toJSONL(log)]);
    const log = [user("start"), answer("first")];
    save(log, 0);
    log[1].message.content[0].text = "edited";
    save([...log, done], 1);
    save(log, 2);
    fs.unlinkSync(file);
    save(log, 3);
    save([...log, done], 3);
    const reordered = [{ content: "start", type: "user" }, log[1], done];
    save(reordered, 4);
    save([{ ...user("start"), toJSON: () => user("custom") }, log[1], done], 5);
    save(reordered, 6);
  });
  seeded("resume repairs a cut line, noncanonical lines or a missing tool result before appending (#400)", (t, store) => {
    const call = { type: "model_response", message: { content: [{ type: "tool_use", id: "t", name: "read", input: {} }] } };
    const [renames, onCut] = [logRenames(t), t.mock.fn()];
    for (const [index, suffix] of ['{"type":', "\r\n", toJSONL([call])].entries()) {
      fs.writeFileSync(store.file("a"), toJSONL([user("start")]) + suffix);
      const log = store.load("a", onCut);
      for (const event of [user("next"), answer("ok")]) {
        log.push(event);
        assert.deepEqual([store.save("a", log, "m", 1), renames()], [true, index + 1]);
      }
      assert.equal(readText(store.file("a")), toJSONL(log));
    }
    assert.equal(onCut.mock.callCount(), 1);
  });
  seeded("a failed append rolls back partial writes and the same step can be saved again (#400)", (t, store) => {
    const truncate = t.mock.method(fs, "ftruncateSync").mock;
    const fail = (fd, data, offset, ...args) => {
      if (!logWrite(data)) return writeSync(fd, data, offset, ...args);
      return offset ? failWith("ENOSPC")() : writeSync(fd, data, offset, 7);
    };
    const [fault, next] = [t.mock.method(fs, "writeSync", fail), [user("start"), answer("next")]];
    assert.throws(() => store.save("a", next, "m", 1, true), { code: "ENOSPC" });
    assert.deepEqual([truncate.callCount(), readText(store.file("a"))], [1, toJSONL([user("start")])]);
    fault.mock.restore();
    assert.deepEqual([store.save("a", next, "m", 1, true), store.load("a")], [true, next]);
    const failClose = () => once(t, "closeSync", failWith("close failed", closeSync), Number(process.platform === "win32"));
    truncate.mockImplementationOnce(failWith("truncate failed", failClose));
    t.mock.method(fs, "writeSync", fail);
    const save = () => store.save("a", [...next, done], "m", 1, true);
    assert.throws(save, (err) => err.code === "ENOSPC" && err.rollbackError?.code === "truncate failed" && err.closeError?.code === "close failed");
  });
  withStore("a log removed before the summary cannot be published or matched (#400)", (t, store) => {
    const log = [user("start")];
    t.mock.method(store, "meta", () => fs.unlinkSync(store.file("a")));
    assert.deepEqual([store.save("a", log, "m", 1), store.holds("a", Buffer.from(toJSONL(log))), fs.readdirSync(store.dir)], [false, false, []]);
  });
  test("deep data and getters are saved by rewriting the log (#400)", (t) => {
    const renames = logRenames(t);
    const getter = (obj) => Object.defineProperty(obj, 0, { enumerable: true, get: () => 1 });
    for (const extra of [JSON.parse("[".repeat(200) + "0" + "]".repeat(200)), getter({}), getter([]), [undefined]]) {
      const log = [{ ...user("start"), extra }];
      assert.equal(toJSONL(seed([...log, done], seed(log)).load("a")), toJSONL([...log, done]));
    }
    assert.ok(seed().save("a", Object.defineProperty([user("start")], 1, { get: () => done }), "m", 1));
    assert.equal(renames(), 10);
  });
  withStore("only two logs retain events, and older fingerprints still detect conflicts (#400)", (_t, store) => {
    for (let i = 0; i < 10; i++) store.save(String(i), [user("a")], "m", 1);
    assert.equal([...store.seen.values()].filter((s) => s.events).length, 2);
    assert.ok(store.seen.get("0").hash);
    fs.writeFileSync(store.file("0"), toJSONL([user("b")]));
    assert.equal(store.save("0", [user("a"), done], "m", 1), false);
  });
  withStore("a sidecar counts only for the session that its file is named after", (_t, store) => {
    store.save("aaaaaaaa", [user("one")], "m", 1);
    store.save("bbbbbbbb", [user("two")], "m", 1);
    const file = path.join(store.dir, "bbbbbbbb.meta.json");
    const meta = JSON.parse(readText(file));
    fs.writeFileSync(path.join(store.dir, "..", "other.jsonl"), fs.readFileSync(store.file("bbbbbbbb")));
    for (const id of ["../other", "aaaaaaaa", 7]) {
      fs.writeFileSync(file, JSON.stringify({ ...meta, id, updated: Date.now() + 60_000 }));
      assert.deepEqual([listed(store, "title"), store.find("../other"), store.rename("bbbbbbbb", "a name")], [["one"], undefined, false]);
    }
  });
  test("project folders and ids", () => {
    assert.notEqual(projectDir("/h", "/a/app"), projectDir("/h", "/b/app"));
    assert.match(path.basename(projectDir("/h", "/a/my app")), /^my-app-[0-9a-f]{8}$/);
    assert.match(newId(), /^[0-9a-f]{8}$/);
    assert.notEqual(newId(), newId());
  });
  test("replay splits model turns back into text and tool calls and keeps the last tasks", () => {
    const turn = answer("Reading.");
    turn.message.content.push({ type: "tool_use", id: "t1", name: "read", input: { path: "a" } });
    const result = { type: "tool_result", id: "t1", name: "read", output: "x", isError: false };
    const log = [user("one"), answer("1"), done, user("two"), turn, result, done];
    const types = (events, turns) => replay(events, turns).map((e) => e.type);
    const last = ["user", "text", "tool_call", "model_response", "tool_result"];
    assert.deepEqual(types(log), ["user", "text", "model_response", ...last]);
    assert.deepEqual(types(log, 1), last);
    const partial = { type: "partial_response", text: "half" };
    assert.deepEqual(replay([user("three"), partial]).slice(1), [{ type: "text", delta: "half" }, partial]);
    const retry = { type: "retry", reason: "stalled", time: 1 };
    const failure = { type: "failure", message: "no answer", retryable: true, time: 2 };
    assert.deepEqual(types([...log, user("three"), retry, failure], 1), ["user"]);
  });
});

describe("pure -c", () => {
  let store, reply, sent;
  beforeEach(() => {
    store = fresh();
    reply = ({ messages }) => ({ text: `saw ${messages.length}` });
    api.reply = (body) => ((sent = JSON.stringify(body)), reply(body));
  });
  const run = async (args, started = () => {}, extra = {}) => {
    const p = start(["-C", store.cwd, ...args], { PURE_HOME: store.home, ...extra });
    started(p.child);
    let stdout = "";
    for await (const line of p.lines) stdout += line + "\n";
    return { status: await p.exited, stdout, stderr: p.stderr() };
  };
  const resume = async (args = ["-c", "go on"]) => {
    const r = await run(args);
    assert.equal(r.status, 0, r.stderr);
    return r;
  };
  test("fails clearly with nothing saved; continues and saves the latest session", async () => {
    const none = await run(["-c", "hi"]);
    assert.notEqual(none.status, 0);
    assert.match(none.stderr, /no saved session for this directory/);
    assert.match((await run(["--resume", "nope", "hi"])).stderr, /no saved session "nope"/);

    store.save("20261201-0900-aaaa", [user("earlier"), answer("ok"), done], "anthropic/x", 1);
    const r = await resume(["-c", "again"]);
    assert.match(r.stdout, /saw 3/, "the model saw the earlier exchange");
    assert.equal(store.list()[0].turns, 2);
    // A one-shot task is a new saved session, and the latest for -c; --no-session leaves the store alone.
    for (const args of [["fresh"], ["--no-session", "unsaved"], ["--no-session", "-c", "peek"]]) {
      assert.equal((await run(args)).status, 0);
      assert.deepEqual(listed(store, "turns"), [1, 2]);
    }
    assert.match((await run(["--no-session", "--session", "x.jsonl", "hi"])).stderr, /don't go together/);
  });
  test("a killed task is saved up to its last whole step, and -c goes on from there", async () => {
    fs.writeFileSync(path.join(store.cwd, "a.txt"), "found it");
    let child;
    const waiting = new Promise((ready) => {
      reply = ({ messages }) => (messages.length === 1 ? { tool: { id: "t1", name: "read", input: { path: "a.txt" } } } : new Promise(() => ready()));
    });
    const killed = run(["look into it"], (c) => (child = c));
    await waiting; // the step after the read: the model does not answer
    child.kill("SIGKILL");
    await killed;
    const [meta] = store.list();
    assert.deepEqual([meta.title, meta.turns], ["look into it", 1]);
    const result = store.load(meta.id).at(-1);
    assert.equal(result.type, "tool_result");
    assert.match(result.output, /found it/);
    assert.ok(!fs.readdirSync(store.dir).some((f) => f.endsWith(".tmp")));
    reply = () => ({ text: "done" });
    await resume();
    assert.match(sent, /found it[\s\S]*go on/);
    assert.equal(store.list().length, 1);
  });
  test("a command that ran when pure was killed: -c tells the model that it was made", async () => {
    const log = path.join(store.cwd, "ran.txt");
    // The command connects to this test, so that the test knows when it runs, and ends when the test lets go of it.
    const server = net.createServer();
    const connected = new Promise((ok) => server.once("connection", ok));
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    const script = `require("fs").appendFileSync(${JSON.stringify(log)}, "ran;"); require("net").connect(${server.address().port}, "127.0.0.1").on("error", () => {}).on("close", () => process.exit()).resume()`;
    fs.writeFileSync(path.join(store.cwd, "deploy.js"), script);
    reply = toolThenDone({ id: "t1", name: "shell", input: { command: "node deploy.js" } });
    // A slow disk: a command that did not wait for the save would run, and be killed, before the save is done.
    const slowDisk = `import fs from "node:fs";
      const sync = fs.fsyncSync;
      fs.fsyncSync = (fd) => (Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400), sync(fd));`;
    let child;
    const env = { NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(slowDisk)}` };
    const killed = run(["--allow", "all", "deploy it"], (c) => (child = c), env);
    const socket = await connected;
    const gone = new Promise((ok) => child.once("exit", ok));
    child.kill("SIGKILL");
    await gone;
    socket.destroy();
    await killed;
    server.close();
    await resume();
    assert.match(sent, /node deploy\.js[\s\S]*may have run in full, in part or not at all[\s\S]*go on/);
    assert.equal(readText(log), "ran;");
  });
  test("a session whose last line was cut off goes on without it, and says so", async () => {
    store.save("abc12345", [user("start"), answer("ok"), done, user("next")], "anthropic/x", 1);
    fs.writeFileSync(store.file("abc12345"), readText(store.file("abc12345")).slice(0, -5));
    assert.match((await resume()).stderr, /the end of session abc12345 is damaged/);
    assert.deepEqual(texts(store.load("abc12345")), ["start", "go on"]);
  });
  test("a session another pure saved meanwhile is kept; this run continues as a new one (#113)", async () => {
    const start = [user("start"), answer("ok"), done];
    store.save("abc12345", start, "anthropic/x", 1);
    // The other window opens the session while this run waits for the model, and saves its turn first.
    const other = new SessionStore(store.home, store.cwd);
    reply = () => {
      other.save("abc12345", [...other.load("abc12345"), user("other window"), answer("ok"), done], "anthropic/x", 1);
      return { text: "done" };
    };
    const r = await resume(["--resume", "abc12345", "second window"]);
    const fork = r.stderr.match(/^pure: session abc12345 was changed by another pure; this conversation continues as session ([0-9a-f]{8})$/m)?.[1];
    assert.ok(fork, r.stderr);
    assert.deepEqual(texts(store.load("abc12345")), ["start", "second window", "other window"]);
    assert.deepEqual(texts(store.load(fork)), ["start", "second window"]);
  });
});
