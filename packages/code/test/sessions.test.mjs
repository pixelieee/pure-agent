// Saved sessions: the store under PURE_HOME, the resume list, replaying a log, and `pure -c`.
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, afterEach, before, describe, test } from "node:test";
import { taskIn } from "../dist/modes/permission-mode.js";
import { AgentSession } from "../dist/session/agent-session.js";
import { LOST_RESULT } from "../dist/session/saved-log.js";
import { newId, projectDir, replay, SessionStore } from "../dist/session/store.js";
import { startPure } from "./start-pure.mjs";

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-sess-")));

const user = (content) => ({ type: "user", content });
const answer = (text) => ({
  type: "model_response",
  message: { role: "assistant", content: [{ type: "text", text }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } },
});
const done = { type: "done", stopReason: "end_turn", turns: 1, result: "", usage: {} };

describe("session store", () => {
  test("a title is the first text of the user's own, or [image] while there is none (#265)", () => {
    const store = new SessionStore(tmp(), tmp());
    const picture = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } };
    const note = { type: "text", text: '<notice source="reply">\nYou already replied\n</notice>' };
    const log = [user([picture, ...taskIn("plan", [], true), ...taskIn("plan", [], false)]), answer("a cat")];
    store.save("aaaaaaaa", log, "m", 1);
    assert.equal(store.meta("aaaaaaaa").title, "[image]");
    log.push(user([note, picture, { type: "text", text: "whose  cat?" }]), answer("yours"));
    store.save("aaaaaaaa", log, "m", 1);
    assert.equal(store.meta("aaaaaaaa").title, "whose cat?");
  });

  test("save, list newest first, find by number or prefix, load", async () => {
    const home = tmp();
    const store = new SessionStore(home, home);
    store.save("20261201-0900-aaaa", [user("first   task\nwith lines"), answer("ok"), done], "openai/m", 1);
    await new Promise((r) => setTimeout(r, 5));
    store.save(
      "20261202-0900-bbbb",
      [
        user([
          { type: "text", text: "second" },
          { type: "text", text: "plan note" },
        ]),
        answer("ok"),
        done,
        user("more"),
        { ...user("and this"), steer: true },
        done,
      ],
      "openai/x",
      2,
    );
    store.save("20261203-0900-cccc", [], "openai/m", 3); // an empty conversation is not saved
    const list = store.list();
    assert.deepEqual(
      list.map((m) => [m.id, m.title, m.turns, m.model]),
      [
        ["20261202-0900-bbbb", "second", 2, "openai/x"],
        ["20261201-0900-aaaa", "first task with lines", 1, "openai/m"],
      ],
    );
    assert.equal(store.find("2")?.id, "20261201-0900-aaaa");
    assert.equal(store.find("20261202")?.id, "20261202-0900-bbbb");
    assert.equal(store.find("2026"), undefined, "an ambiguous prefix finds nothing");
    assert.equal(store.load("20261201-0900-aaaa").length, 3);
    if (process.platform !== "win32") assert.equal(fs.statSync(store.file("20261201-0900-aaaa")).mode & 0o777, 0o600);
    // A damaged sidecar hides only that session.
    fs.writeFileSync(path.join(store.dir, "20261201-0900-aaaa.meta.json"), "{");
    assert.deepEqual(
      store.list().map((m) => m.id),
      ["20261202-0900-bbbb"],
    );
    // Another directory has its own list.
    assert.deepEqual(new SessionStore(home, path.join(home, "other")).list(), []);
  });

  test("a save during a task writes the sidecar once; the first save removes old temporary files, not new ones", () => {
    const home = tmp();
    const seed = new SessionStore(home, home);
    seed.save("abc12345", [user("a")], "x", 1);
    const [old, young] = ["dead0000.jsonl.1.tmp", "dead0000.jsonl.2.tmp"].map((n) => path.join(seed.dir, n));
    fs.writeFileSync(old, "");
    fs.writeFileSync(young, "");
    fs.utimesSync(old, new Date(0), new Date(0));
    const store = new SessionStore(home, home);
    store.load("abc12345");
    const sidecar = () => store.meta("abc12345").updated;
    const before = sidecar();
    while (Date.now() === before);
    store.save("abc12345", [user("a"), answer("ok")], "x", 1, true);
    assert.equal(sidecar(), before);
    assert.equal(store.load("abc12345").length, 2);
    store.save("abc12345", [user("a"), answer("ok"), user("b")], "x", 1, true);
    assert.equal(store.meta("abc12345").turns, 2);
    assert.deepEqual([fs.existsSync(old), fs.existsSync(young)], [false, true]);
    // Another session is saved, then this task's next step: this one is the latest.
    store.save("fff00000", [user("other")], "x", 1);
    const latest = store.meta("fff00000").updated;
    while (Date.now() <= latest + 20);
    store.save("abc12345", [user("a"), answer("ok"), user("b"), answer("ok")], "x", 1, true);
    assert.equal(store.list()[0].id, "abc12345");
  });

  test("a save never overwrites a log changed on disk since this store read or wrote it (#113)", () => {
    const home = tmp();
    const start = [user("start"), answer("ok"), done];
    new SessionStore(home, home).save("abc12345", start, "openai/m", 1);
    // Two processes continue the same session.
    const a = new SessionStore(home, home);
    const b = new SessionStore(home, home);
    a.load("abc12345");
    b.load("abc12345");
    assert.equal(a.save("abc12345", [...start, user("first window"), answer("ok"), done], "openai/m", 1), true);
    assert.equal(b.save("abc12345", [...start, user("second window"), answer("ok"), done], "openai/m", 1), false);
    const texts = (log) => log.filter((e) => e.type === "user").map((e) => e.content);
    assert.deepEqual(texts(new SessionStore(home, home).load("abc12345")), ["start", "first window"]);
    assert.equal(new SessionStore(home, home).list()[0].turns, 2, "the sidecar is left alone too");
    // The store's own last write is not a change.
    assert.equal(a.save("abc12345", [...start, user("first window"), answer("ok"), done, user("more"), done], "openai/m", 1), true);
    // A change of the same length is still a change.
    const file = a.file("abc12345");
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace('"more"', '"more"'.toUpperCase()));
    assert.equal(a.save("abc12345", start, "openai/m", 1), false);
    // A log this store never read is not overwritten; one that is gone can be written again.
    assert.equal(new SessionStore(home, home).save("abc12345", start, "openai/m", 1), false);
    fs.rmSync(file);
    assert.equal(b.save("abc12345", start, "openai/m", 1), true);
  });

  test("a save by another pure while this one writes is not overwritten", () => {
    const home = tmp();
    const start = [user("start"), answer("ok"), done];
    new SessionStore(home, home).save("abc12345", start, "openai/m", 1);
    const logB = [...start, user("from B"), answer("ok"), done];
    /** Have `a` save `log`, and another pure save logB between its check and the moment its file takes its place. */
    const saveWhileBSaves = (log) => {
      const [a, b] = [new SessionStore(home, home), new SessionStore(home, home)];
      a.load("abc12345");
      b.load("abc12345");
      const realOpen = fs.openSync;
      let bSaved;
      const appendFlags = fs.constants.O_RDWR | fs.constants.O_APPEND;
      fs.openSync = function (file, ...rest) {
        if (String(file).endsWith(".tmp") || (String(file).endsWith(".jsonl") && rest[0] === appendFlags)) {
          fs.openSync = realOpen;
          bSaved = b.save("abc12345", logB, "openai/m", 1);
        }
        return realOpen.call(this, file, ...rest);
      };
      try {
        return { a: a.save("abc12345", log, "openai/m", 1), b: bSaved };
      } finally {
        fs.openSync = realOpen;
      }
    };
    assert.deepEqual(saveWhileBSaves([...start, user("from A"), answer("ok"), done]), { a: false, b: true });
    const store = new SessionStore(home, home);
    assert.deepEqual(
      store
        .load("abc12345")
        .filter((e) => e.type === "user")
        .map((e) => e.content),
      ["start", "from B"],
    );
    assert.deepEqual(fs.readdirSync(store.dir).sort(), ["abc12345.jsonl", "abc12345.meta.json"], "nothing is left behind");
  });

  test("a save with nothing new needs no new session when another pure saves meanwhile", () => {
    const home = tmp();
    const start = [user("start"), answer("ok"), done];
    new SessionStore(home, home).save("abc12345", start, "openai/m", 1);
    const [a, b] = [new SessionStore(home, home), new SessionStore(home, home)];
    a.load("abc12345");
    b.load("abc12345");
    const realStat = fs.statSync;
    let bSaved = false;
    fs.statSync = function (file, ...rest) {
      if (!bSaved && String(file).endsWith("abc12345.jsonl")) {
        bSaved = true;
        fs.statSync = realStat;
        b.save("abc12345", [...start, user("from B")], "openai/m", 1);
      }
      return realStat.call(this, file, ...rest);
    };
    try {
      assert.equal(a.save("abc12345", start, "openai/m", 1), true);
    } finally {
      fs.statSync = realStat;
    }
    const reader = new SessionStore(home, home);
    assert.equal(reader.load("abc12345").length, 4, "what the other one saved is kept");
    assert.equal(reader.meta("abc12345").turns, 2, "the other sidecar is not overwritten");
  });

  test("a sidecar counts only for the session that its file is named after", () => {
    const store = new SessionStore(tmp(), tmp());
    store.save("aaaaaaaa", [user("one")], "m", 1);
    store.save("bbbbbbbb", [user("two")], "m", 1);
    const file = path.join(store.dir, "bbbbbbbb.meta.json");
    const meta = JSON.parse(fs.readFileSync(file, "utf8"));
    fs.writeFileSync(path.join(store.dir, "..", "other.jsonl"), fs.readFileSync(store.file("bbbbbbbb")));
    for (const id of ["../other", "aaaaaaaa", 7]) {
      fs.writeFileSync(file, JSON.stringify({ ...meta, id, updated: Date.now() + 60_000 }));
      assert.deepEqual(
        store.list().map((m) => m.title),
        ["one"],
      );
      assert.equal(store.find("../other"), undefined);
      assert.equal(store.rename("bbbbbbbb", "a name"), false);
    }
  });

  test("project folders and ids", () => {
    assert.notEqual(projectDir("/h", "/a/app"), projectDir("/h", "/b/app"));
    assert.match(path.basename(projectDir("/h", "/a/my app")), /^my-app-[0-9a-f]{8}$/);
    assert.match(newId(), /^[0-9a-f]{8}$/);
    assert.notEqual(newId(), newId());
  });

  test("incremental append works through AgentSession across multiple turns without rewriting or re-reading the log (#400)", async (t) => {
    const [home, cwd] = [tmp(), tmp()];
    const store = new SessionStore(home, cwd);
    const api = {
      name: "fake",
      async sample(req) {
        return {
          id: "m",
          type: "message",
          role: "assistant",
          model: req.model,
          content: [{ type: "text", text: `reply-${req.messages.length}` }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        };
      },
    };
    const session = new AgentSession({
      agent: { cwd, tools: [] },
      provider: "openai",
      api,
      providerWhy: "test",
      model: "m1",
      effort: "high",
      compat: false,
      env: {},
      store,
    });
    session.newSession();
    const renames = t.mock.method(fs, "renameSync").mock;
    const run1 = session.stream("turn one");
    for await (const _e of run1) {
      // drain
    }
    await run1.result;
    const reads = t.mock.method(fs, "readFileSync").mock;
    const run2 = session.stream("turn two");
    for await (const _e of run2) {
      // drain
    }
    await run2.result;
    assert.equal(
      renames.calls.filter((c) => String(c.arguments[1]).endsWith(".jsonl")).length,
      1,
      "only the initial save creates the log via rename",
    );
    assert.equal(reads.calls.filter((c) => String(c.arguments[0]).endsWith(".jsonl")).length, 0, "incremental append turns never re-read the log");
    const loaded = new SessionStore(home, cwd).load(session.id);
    assert.deepEqual(
      loaded.filter((e) => e.type === "user").map((e) => e.content),
      ["turn one", "turn two"],
    );

    // Resuming another saved session keeps both cached across the outgoing save, so the resumed turn also appends.
    const otherStore = new SessionStore(home, cwd);
    otherStore.save("deadbeef", [user("resumed start"), answer("ok"), done], "openai/m1", 1);
    const renamesBeforeResume = renames.calls.filter((c) => String(c.arguments[1]).endsWith(".jsonl")).length;
    await session.resume(otherStore.meta("deadbeef"));
    const readsAfterResume = reads.calls.filter((c) => String(c.arguments[0]).endsWith(".jsonl")).length;
    const run3 = session.stream("turn three");
    for await (const _e of run3) {
      // drain
    }
    await run3.result;
    assert.equal(
      renames.calls.filter((c) => String(c.arguments[1]).endsWith(".jsonl")).length,
      renamesBeforeResume,
      "resume and resumed turn append without rewriting either log",
    );
    assert.equal(
      reads.calls.filter((c) => String(c.arguments[0]).endsWith(".jsonl")).length,
      readsAfterResume,
      "resumed turn appends without re-reading the resumed log",
    );
  });

  test("a hard-linked log is replaced atomically without changing the backup (#400)", (t) => {
    const store = new SessionStore(tmp(), tmp());
    const start = [user("start")];
    assert.equal(store.save("abc12345", start, "m", 1), true);
    const file = store.file("abc12345");
    const backup = `${file}.bak`;
    fs.linkSync(file, backup);
    const beforeBackup = fs.readFileSync(backup, "utf8");
    const log = [...store.load("abc12345"), done];
    const realOpen = fs.openSync;
    const openMock = t.mock.method(fs, "openSync", (p, ...rest) => {
      if (String(p).endsWith(".tmp")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
      return realOpen.call(fs, p, ...rest);
    });
    assert.throws(() => store.save("abc12345", log, "m", 1), { code: "EACCES" });
    openMock.mock.restore();
    assert.equal(fs.readFileSync(backup, "utf8"), beforeBackup);
    const realRename = fs.renameSync;
    const failOnce = t.mock.method(fs, "renameSync", () => {
      failOnce.mock.restore();
      throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
    });
    assert.throws(() => store.save("abc12345", log, "m", 1), { code: "ENOSPC" });
    assert.equal(fs.readFileSync(backup, "utf8"), beforeBackup);
    assert.equal(store.save("abc12345", log, "m", 1), true);
    assert.deepEqual(store.load("abc12345"), log);
    assert.equal(fs.readFileSync(backup, "utf8"), beforeBackup);
    assert.equal(fs.renameSync, realRename);
  });

  test("a failed or partial append rolls back cleanly and later saves recover (#400)", (t) => {
    const store = new SessionStore(tmp(), tmp());
    const log = [user("start")];
    assert.equal(store.save("abc12345", log, "m", 1), true);
    const file = store.file("abc12345");
    const before = fs.readFileSync(file, "utf8");
    const realWriteSync = fs.writeSync;
    const next = [...log, answer("partial-failure"), done];
    const writeMock = t.mock.method(fs, "writeSync", (fd, buf, offset, length, position) => {
      if (Buffer.isBuffer(buf) && buf.includes("partial-failure")) {
        const half = Math.max(1, Math.floor(length / 2));
        realWriteSync.call(fs, fd, buf, offset, half, position);
        throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
      }
      return realWriteSync.call(fs, fd, buf, offset, length, position);
    });
    assert.throws(() => store.save("abc12345", next, "m", 1, true), { code: "ENOSPC" });
    writeMock.mock.restore();
    assert.equal(fs.readFileSync(file, "utf8"), before);
    assert.equal(store.save("abc12345", next, "m", 1), true);
    assert.deepEqual(new SessionStore(store.home, store.cwd).load("abc12345"), next);
  });

  test("a concurrent append right before writeSync preserves the other writer on both commit and ENOSPC rollback (#400)", (t) => {
    for (const failA of [false, true]) {
      const home = tmp();
      const start = [user("start")];
      new SessionStore(home, home).save("abc12345", start, "m", 1);
      const [a, b] = [new SessionStore(home, home), new SessionStore(home, home)];
      const logA = a.load("abc12345");
      const logB = b.load("abc12345");
      const realWriteSync = fs.writeSync;
      let triggered = false;
      const writeMock = t.mock.method(fs, "writeSync", (fd, buf, offset, length, position) => {
        if (!triggered && Buffer.isBuffer(buf) && buf.includes("from A")) {
          triggered = true;
          assert.equal(b.save("abc12345", [...logB, user("from B")], "m", 1), true);
          if (failA) {
            const half = Math.max(1, Math.floor(length / 2));
            realWriteSync.call(fs, fd, buf, offset, half, position);
            throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
          }
        }
        return realWriteSync.call(fs, fd, buf, offset, length, position);
      });
      try {
        if (failA) assert.throws(() => a.save("abc12345", [...logA, user("from A")], "m", 1, true), { code: "ENOSPC" });
        else assert.equal(a.save("abc12345", [...logA, user("from A")], "m", 1), false);
      } finally {
        writeMock.mock.restore();
      }
      assert.deepEqual(
        new SessionStore(home, home).load("abc12345").map((e) => e.content),
        ["start", "from B"],
      );
    }

    // Identical concurrent event + ENOSPC before A writes any bytes: rollback must NOT remove B's complete event.
    {
      const home = tmp();
      const start = [user("start")];
      new SessionStore(home, home).save("abc12345", start, "m", 1);
      const [a, b] = [new SessionStore(home, home), new SessionStore(home, home)];
      const logA = a.load("abc12345");
      const logB = b.load("abc12345");
      const sameEvent = user("same-event");
      const realWriteSync = fs.writeSync;
      let fired = false;
      const writeMock = t.mock.method(fs, "writeSync", (fd, buf, offset, length, position) => {
        if (!fired && Buffer.isBuffer(buf) && buf.includes("same-event")) {
          fired = true;
          assert.equal(b.save("abc12345", [...logB, sameEvent], "m", 1), true);
          // Even when A writes 8 partial bytes of a multi-event append before throwing, B's complete event must survive.
          realWriteSync.call(fs, fd, buf, offset, 8, position);
          throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        }
        return realWriteSync.call(fs, fd, buf, offset, length, position);
      });
      try {
        assert.throws(() => a.save("abc12345", [...logA, sameEvent, answer("second")], "m", 1, true), { code: "ENOSPC" });
      } finally {
        writeMock.mock.restore();
      }
      assert.deepEqual(
        new SessionStore(home, home).load("abc12345").map((e) => e.content),
        ["start", "same-event"],
      );
    }

    // B extends A's visible append during A's fsync with an identical event: A must NOT truncate B's event or overwrite B's sidecar.
    {
      const home = tmp();
      const start = [user("start")];
      new SessionStore(home, home).save("abc12345", start, "m", 1);
      const [a, b] = [new SessionStore(home, home), new SessionStore(home, home)];
      const logA = a.load("abc12345");
      const realFsync = fs.fsyncSync;
      let fired = false;
      const fsyncMock = t.mock.method(fs, "fsyncSync", (fd) => {
        const res = realFsync.call(fs, fd);
        if (!fired) {
          fired = true;
          const seenByB = b.load("abc12345");
          assert.equal(b.save("abc12345", [...seenByB, user("continue")], "m", 1), true);
        }
        return res;
      });
      try {
        assert.equal(a.save("abc12345", [...logA, user("continue")], "m", 1), true);
      } finally {
        fsyncMock.mock.restore();
      }
      const reader = new SessionStore(home, home);
      assert.deepEqual(
        reader.load("abc12345").map((e) => e.content),
        ["start", "continue", "continue"],
      );
      assert.equal(reader.meta("abc12345").turns, 3);
      assert.equal(a.save("abc12345", [...logA, user("continue"), user("later")], "m", 1), false);
    }

    // Equal-sized replacement right after replaceFile does not contaminate A's stamp cache or sidecar.
    {
      const home = tmp();
      const a = new SessionStore(home, home);
      const file = a.file("abc12345");
      const realRename = fs.renameSync;
      let injected = false;
      const renameMock = t.mock.method(fs, "renameSync", (from, to) => {
        const res = realRename.call(fs, from, to);
        if (!injected && String(to) === file) {
          injected = true;
          fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace("alpha", "bravo"));
        }
        return res;
      });
      try {
        assert.equal(a.save("abc12345", [user("alpha")], "m", 1), true);
      } finally {
        renameMock.mock.restore();
      }
      assert.equal(a.meta("abc12345"), undefined, "diverged save skips writing a stale sidecar");
      assert.equal(a.save("abc12345", [user("alpha"), user("next")], "m", 1), false);
      assert.deepEqual(
        new SessionStore(home, home).load("abc12345").map((e) => e.content),
        ["bravo"],
      );
    }

    // Hard-link check fails closed on transient stat EIO (never writes in place over a hard-linked backup).
    {
      const store = new SessionStore(tmp(), tmp());
      const start = [user("start")];
      assert.equal(store.save("abc12345", start, "m", 1), true);
      const file = store.file("abc12345");
      const backup = `${file}.bak`;
      fs.linkSync(file, backup);
      const beforeBackup = fs.readFileSync(backup, "utf8");
      const log = [...store.load("abc12345"), done];
      const realStat = fs.statSync;
      const realOpen = fs.openSync;
      let statCalls = 0;
      const statMock = t.mock.method(fs, "statSync", (p, opts) => {
        if (String(p) === file && opts?.bigint && ++statCalls === 2) throw Object.assign(new Error("EIO"), { code: "EIO" });
        return realStat.call(fs, p, opts);
      });
      const openMock = t.mock.method(fs, "openSync", (p, ...rest) => {
        if (String(p).endsWith(".tmp")) throw Object.assign(new Error("EACCES"), { code: "EACCES" });
        return realOpen.call(fs, p, ...rest);
      });
      try {
        assert.throws(() => store.save("abc12345", log, "m", 1), { code: "EACCES" });
      } finally {
        statMock.mock.restore();
        openMock.mock.restore();
      }
      assert.equal(fs.readFileSync(backup, "utf8"), beforeBackup);
    }
  });

  test("a file whose time changes right after an append is still this conversation, and is listed (#400)", (t) => {
    const store = new SessionStore(tmp(), tmp());
    const file = store.file("abc12345");
    const log = [user("start")];
    const { openSync, closeSync, readFileSync } = fs;
    let [appending, touched, unreadable] = [undefined, 0, false];
    const open = t.mock.method(fs, "openSync", (p, flags, ...rest) => {
      const fd = openSync.call(fs, p, flags, ...rest);
      if (p === file && typeof flags === "number" && flags & fs.constants.O_APPEND) appending = fd;
      return fd;
    });
    // As a file server that sets the time at close, or a sync program, does. The size and the content stay.
    const close = t.mock.method(fs, "closeSync", (fd) => {
      closeSync.call(fs, fd);
      if (fd !== appending) return;
      appending = undefined;
      fs.utimesSync(file, new Date(), new Date(Date.now() + ++touched * 1000));
    });
    assert.equal(store.save("abc12345", log, "m", 1), true);
    for (let i = 0; i < 6; i++) {
      log.push(answer(`reply ${i}`), done, user(`turn ${i}`));
      assert.equal(store.save("abc12345", log, "m", 1), true, `save ${i} does not take it for another pure's`);
      assert.equal(store.list()[0]?.turns, i + 2, "the summary is up to date");
    }
    // After an append whose stamp can't be kept the log is written whole, which gives it one again.
    assert.equal(touched, 3);
    // A scanner that holds the file then: the turn is on the disk, and only the summary waits.
    const read = t.mock.method(fs, "readFileSync", (p, ...rest) => {
      if (unreadable && p === file) throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      return readFileSync.call(fs, p, ...rest);
    });
    log.push(answer("last reply"), done, user("held"));
    unreadable = true;
    assert.equal(store.save("abc12345", log, "m", 1), true);
    unreadable = false;
    assert.equal(touched, 4);
    for (const mock of [open, close, read]) mock.mock.restore();
    assert.deepEqual(new SessionStore(store.home, store.cwd).load("abc12345"), log);
    // What another pure did write is still noticed.
    fs.appendFileSync(file, JSON.stringify(user("from B")) + "\n");
    assert.equal(store.save("abc12345", [...log, done], "m", 1), false);
  });

  test("a session is listed on a file system whose file numbers change (#400)", (t) => {
    const store = new SessionStore(tmp(), tmp());
    const realStat = fs.statSync;
    let n = 0n;
    t.mock.method(fs, "statSync", (p, opts) => {
      const st = realStat.call(fs, p, opts);
      if (opts?.bigint && String(p).endsWith(".jsonl")) st.ino = ++n;
      return st;
    });
    const log = [user("start")];
    for (let i = 0; i < 3; i++) {
      assert.equal(store.save("abc12345", log, "m", 1), true);
      assert.equal(store.list()[0]?.turns, i + 1);
      log.push(answer("ok"), done, user(`turn ${i}`));
    }
  });

  test("in-place prefix mutations and synthesized LOST_RESULT recovery events are persisted (#400)", () => {
    const store = new SessionStore(tmp(), tmp());
    const log = [user("original")];
    assert.equal(store.save("abc12345", log, "m", 1), true);
    log[0].content = "edited";
    log.push(done);
    assert.equal(store.save("abc12345", log, "m", 1), true);
    assert.equal(new SessionStore(store.home, store.cwd).load("abc12345")[0].content, "edited");

    const openCall = {
      type: "model_response",
      message: {
        role: "assistant",
        content: [{ type: "tool_use", id: "c1", name: "shell", input: { command: "echo hi" } }],
        stop_reason: "tool_use",
        usage: { input_tokens: 1, output_tokens: 1 },
      },
    };
    const store2 = new SessionStore(tmp(), tmp());
    assert.equal(store2.save("deadbeef", [user("run"), openCall], "m", 1), true);
    const reader = new SessionStore(store2.home, store2.cwd);
    const resumed = reader.load("deadbeef");
    assert.equal(resumed.at(-1).type, "tool_result");
    assert.equal(resumed.at(-1).output, LOST_RESULT);
    const next = [...resumed, user("continue"), done];
    assert.equal(reader.save("deadbeef", next, "m", 1), true);
    const reopened = new SessionStore(store2.home, store2.cwd).load("deadbeef");
    assert.equal(reopened.length, next.length);
    assert.equal(reopened[2].type, "tool_result");
    assert.equal(reopened[2].output, LOST_RESULT);
  });

  test("a damaged or rewritten log falls back to atomic replacement instead of appending (#400)", () => {
    const store = new SessionStore(tmp(), tmp());
    const start = [user("start")];
    assert.equal(store.save("abc12345", start, "m", 1), true);
    const file = store.file("abc12345");
    fs.appendFileSync(file, '{"type":"user","content":"cut');
    let cut = false;
    const loaded = store.load("abc12345", () => (cut = true));
    assert.equal(cut, true);
    const repaired = [...loaded, answer("fixed"), done];
    assert.equal(store.save("abc12345", repaired, "m", 1), true);
    let cutAfter = false;
    assert.deepEqual(
      store.load("abc12345", () => (cutAfter = true)),
      repaired,
    );
    assert.equal(cutAfter, false);
    const replaced = [user("fresh"), done];
    assert.equal(store.save("abc12345", replaced, "m", 1), true);
    assert.deepEqual(store.load("abc12345"), replaced);
  });

  test("replay splits model turns back into text and tool calls and keeps the last tasks", () => {
    const turn = {
      type: "model_response",
      message: {
        content: [
          { type: "text", text: "Reading." },
          { type: "tool_use", id: "t1", name: "read", input: { path: "a" } },
        ],
      },
    };
    const log = [
      user("one"),
      answer("1"),
      done,
      user("two"),
      turn,
      { type: "tool_result", id: "t1", name: "read", output: "x", isError: false },
      done,
    ];
    assert.deepEqual(
      replay(log).map((e) => e.type),
      ["user", "text", "model_response", "user", "text", "tool_call", "model_response", "tool_result"],
    );
    assert.deepEqual(
      replay(log, 1).map((e) => e.type),
      ["user", "text", "tool_call", "model_response", "tool_result"],
    );
    assert.deepEqual(replay([user("three"), { type: "partial_response", text: "half" }]).slice(1), [
      { type: "text", delta: "half" },
      { type: "partial_response", text: "half" },
    ]);
    // Retries and a failure are in the file for diagnosis; a resumed transcript does not draw them.
    const failed = [
      user("three"),
      { type: "retry", reason: "stalled", time: 1 },
      { type: "failure", message: "no answer", retryable: true, time: 2 },
    ];
    assert.deepEqual(
      replay([...log, ...failed], 1).map((e) => e.type),
      ["user"],
    );
  });
});

// A fake Messages API that answers with the number of messages it was sent. `whileAnswering` runs before
// each answer, while the pure under test is mid-task.
let baseURL;
let whileAnswering = () => {};
/** The answer for a request with n messages: { text } or { tool }; undefined leaves it without one. Default: "saw n". */
let reply = (n) => ({ text: `saw ${n}` });
let onHang = () => {};
/** The body of the last request. */
let sent = "";
const server = http.createServer((req, res) => {
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", () => {
    whileAnswering();
    sent = body;
    const r = reply(JSON.parse(body).messages.length);
    if (!r) return onHang();
    const events = [
      {
        type: "message_start",
        message: {
          id: "m",
          type: "message",
          role: "assistant",
          model: "x",
          content: [],
          stop_reason: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        },
      },
      { type: "content_block_start", index: 0, content_block: r.tool ? { type: "tool_use", ...r.tool, input: {} } : { type: "text", text: "" } },
      {
        type: "content_block_delta",
        index: 0,
        delta: r.tool ? { type: "input_json_delta", partial_json: JSON.stringify(r.tool.input) } : { type: "text_delta", text: r.text },
      },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: r.tool ? "tool_use" : "end_turn" }, usage: { output_tokens: 1 } },
      { type: "message_stop" },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const e of events) res.write(`event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`);
    res.end();
  });
});
before(() => new Promise((ok) => server.listen(0, "127.0.0.1", () => ((baseURL = `http://127.0.0.1:${server.address().port}`), ok()))));
after(() => server.close());

describe("pure -c", () => {
  const saw = reply;
  afterEach(() => void (reply = saw));
  // Async: the fake API runs in this process, so a blocking spawn would never get its answers.
  const run = (args, home, cwd, started = () => {}, nodeArgs = []) =>
    new Promise((resolve) => {
      const child = startPure(["-C", cwd, ...args], {
        nodeArgs,
        env: { ANTHROPIC_API_KEY: "test-key", ANTHROPIC_BASE_URL: baseURL, PURE_HOME: home },
        stdio: ["ignore", "pipe", "pipe"],
      });
      started(child);
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => (stdout += d));
      child.stderr.on("data", (d) => (stderr += d));
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });

  test("fails clearly with nothing saved; continues and saves the latest session", async () => {
    const home = tmp();
    const cwd = tmp();
    const none = await run(["-c", "hi"], home, cwd);
    assert.notEqual(none.status, 0);
    assert.match(none.stderr, /no saved session for this directory/);
    assert.match((await run(["--resume", "nope", "hi"], home, cwd)).stderr, /no saved session "nope"/);

    const store = new SessionStore(home, cwd);
    store.save("20261201-0900-aaaa", [user("earlier"), answer("ok"), done], "anthropic/x", 1);
    const r = await run(["-c", "again"], home, cwd);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /saw 3/, "the model saw the earlier exchange");
    assert.equal(store.list()[0].turns, 2);
    // A one-shot task is a new saved session, and the latest for -c; --no-session leaves the store alone.
    assert.equal((await run(["fresh"], home, cwd)).status, 0);
    assert.equal(store.list().length, 2);
    assert.equal(store.list()[0].turns, 1);
    assert.equal((await run(["--no-session", "unsaved"], home, cwd)).status, 0);
    assert.equal((await run(["--no-session", "-c", "peek"], home, cwd)).status, 0);
    assert.equal(store.list().length, 2);
    assert.equal(store.list()[0].turns, 1, "-c with --no-session does not save over the session");
    assert.match((await run(["--no-session", "--session", "x.jsonl", "hi"], home, cwd)).stderr, /don't go together/);
  });

  test("a killed task is saved up to its last whole step, and -c goes on from there", async () => {
    const home = tmp();
    const cwd = tmp();
    fs.writeFileSync(path.join(cwd, "a.txt"), "found it");
    reply = (n) => (n === 1 ? { tool: { id: "t1", name: "read", input: { path: "a.txt" } } } : undefined);
    let child;
    const waiting = new Promise((ok) => (onHang = ok));
    const killed = run(["look into it"], home, cwd, (c) => (child = c));
    await waiting; // the step after the read: the model does not answer
    const store = new SessionStore(home, cwd);
    child.kill("SIGKILL");
    await killed;
    const [meta] = store.list();
    assert.equal(meta.title, "look into it");
    assert.equal(meta.turns, 1);
    const log = store.load(meta.id);
    assert.equal(log.at(-1).type, "tool_result");
    assert.match(log.at(-1).output, /found it/);
    assert.deepEqual(
      fs.readdirSync(store.dir).filter((f) => f.endsWith(".tmp")),
      [],
    );
    reply = () => ({ text: "done" });
    const r = await run(["-c", "go on"], home, cwd);
    assert.equal(r.status, 0, r.stderr);
    assert.match(sent, /found it[\s\S]*go on/);
    assert.equal(store.list().length, 1);
  });

  test("a command that ran when pure was killed: -c tells the model that it was made", async () => {
    const home = tmp();
    const cwd = tmp();
    const log = path.join(cwd, "ran.txt");
    // The command connects to this test, so that the test knows when it runs, and ends when the test lets go of it.
    const server = net.createServer();
    const connected = new Promise((ok) => server.once("connection", ok));
    await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
    const script = `require("fs").appendFileSync(${JSON.stringify(log)}, "ran;"); require("net").connect(${server.address().port}, "127.0.0.1").on("error", () => {}).on("close", () => process.exit()).resume()`;
    fs.writeFileSync(path.join(cwd, "deploy.js"), script);
    reply = (n) => (n === 1 ? { tool: { id: "t1", name: "shell", input: { command: "node deploy.js" } } } : { text: "done" });
    // A slow disk: a command that did not wait for the save would run, and be killed, before the save is done.
    const slowDisk = `import fs from "node:fs";
      const sync = fs.fsyncSync;
      fs.fsyncSync = (fd) => (Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 400), sync(fd));`;
    let child;
    const killed = run(["--allow", "all", "deploy it"], home, cwd, (c) => (child = c), [
      "--import",
      `data:text/javascript,${encodeURIComponent(slowDisk)}`,
    ]);
    const socket = await connected;
    const gone = new Promise((ok) => child.once("exit", ok));
    child.kill("SIGKILL");
    await gone;
    socket.destroy();
    await killed;
    server.close();
    const r = await run(["-c", "go on"], home, cwd);
    assert.equal(r.status, 0, r.stderr);
    assert.match(sent, /node deploy\.js[\s\S]*may have run in full, in part or not at all[\s\S]*go on/);
    assert.equal(fs.readFileSync(log, "utf8"), "ran;");
  });

  test("a session whose last line was cut off goes on without it, and says so", async () => {
    const home = tmp();
    const cwd = tmp();
    const store = new SessionStore(home, cwd);
    store.save("abc12345", [user("start"), answer("ok"), done, user("next")], "anthropic/x", 1);
    fs.writeFileSync(store.file("abc12345"), fs.readFileSync(store.file("abc12345"), "utf8").slice(0, -5));
    const r = await run(["-c", "go on"], home, cwd);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /the end of session abc12345 is damaged/);
    const prompts = store.load("abc12345").filter((e) => e.type === "user");
    assert.deepEqual(
      prompts.map((e) => e.content),
      ["start", "go on"],
    );
  });

  test("a session another pure saved meanwhile is kept; this run continues as a new one (#113)", async () => {
    const home = tmp();
    const cwd = tmp();
    const start = [user("start"), answer("ok"), done];
    new SessionStore(home, cwd).save("abc12345", start, "anthropic/x", 1);
    // The other window opens the session while this run waits for the model, and saves its turn first.
    const other = new SessionStore(home, cwd);
    whileAnswering = () => other.save("abc12345", [...other.load("abc12345"), user("other window"), answer("ok"), done], "anthropic/x", 1);
    let r;
    try {
      r = await run(["--resume", "abc12345", "second window"], home, cwd);
    } finally {
      whileAnswering = () => {};
    }
    assert.equal(r.status, 0, r.stderr);
    const fork = r.stderr.match(/^pure: session abc12345 was changed by another pure; this conversation continues as session ([0-9a-f]{8})$/m)?.[1];
    assert.ok(fork, r.stderr);
    const texts = (id) =>
      new SessionStore(home, cwd)
        .load(id)
        .filter((e) => e.type === "user")
        .map((e) => e.content);
    assert.deepEqual(texts("abc12345"), ["start", "second window", "other window"]);
    assert.deepEqual(texts(fork), ["start", "second window"]);
  });
});
