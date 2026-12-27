import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { constants } from "node:os";
import { describe, test } from "node:test";
import { modes, Terminal } from "../dist/index.js";

function fakeTty({ columns = 80, rows = 24 } = {}) {
  const input = Object.assign(new EventEmitter(), { isTTY: true, raw: false, resumed: false });
  input.setRawMode = (on) => (input.raw = on);
  input.resume = () => (input.resumed = true);
  input.pause = () => (input.resumed = false);
  const output = Object.assign(new EventEmitter(), { columns, rows, written: "" });
  output.write = (s) => ((output.written += s), true);
  const proc = Object.assign(new EventEmitter(), { pid: 4242, killed: [] });
  proc.kill = (pid, sig) => {
    if (sig === "SIGBREAK" && proc.noBreak) throw new Error("ENOSYS");
    proc.killed.push([pid, sig]);
  };
  proc.exit = (code) => (proc.exitCode = code);
  return { input, output, proc };
}
const setup = (opts = {}) => {
  const tty = fakeTty();
  const events = [];
  const term = new Terminal({ input: tty.input, output: tty.output, process: tty.proc, platform: "linux", pasteInterval: 0, ...opts });
  return { ...tty, term, events, start: (onResize) => term.start((e) => events.push(e), onResize) };
};

describe("tui terminal", () => {
  test("start enables raw mode and the keyboard protocols; stop restores both", () => {
    for (const platform of ["linux", "win32"]) {
      const t = setup({ platform });
      t.start();
      assert.equal(t.input.raw, true);
      assert.equal(t.output.written, modes(platform).enable);
      assert.match(t.output.written, /\x1b\[\?2004h/);
      assert.match(t.output.written, platform === "win32" ? /\x1b\[\?9001h/ : /\x1b\[>1u\x1b\[>4;2m/);
      t.term.stop();
      assert.equal(t.input.raw, false);
      assert.ok(t.output.written.endsWith(modes(platform).disable));
      assert.equal(t.input.listenerCount("data"), 0);
      assert.equal(t.proc.listenerCount("exit"), 0);
    }
    const { disable } = modes("linux");
    for (const seq of ["\x1b[?2004l", "\x1b[<u", "\x1b[>4;0m", "\x1b[?25h", "\x1b[0m", "\x1b[?2026l"]) assert.ok(disable.includes(seq), seq);
  });

  test("process exit and every terminating signal restore the terminal", () => {
    const a = setup();
    a.start();
    a.proc.emit("exit", 0);
    assert.ok(a.output.written.endsWith(modes("linux").disable));
    for (const [platform, sig] of [
      ["linux", "SIGTERM"],
      ["linux", "SIGINT"],
      ["linux", "SIGHUP"],
      ["win32", "SIGBREAK"],
      ["win32", "SIGINT"],
    ]) {
      const b = setup({ platform });
      b.start();
      b.proc.emit(sig, sig);
      assert.ok(b.output.written.endsWith(modes(platform).disable), `${platform} ${sig}`);
      assert.match(modes(platform).disable, platform === "win32" ? /\x1b\[\?2004l\x1b\[\?9001l/ : /\x1b\[\?2004l/);
      assert.equal(b.input.raw, false);
      assert.deepEqual(b.proc.killed, [[4242, sig]], "the signal is re-raised once our handler is gone");
      assert.equal(b.proc.listenerCount(sig), 0);
    }
    const c = setup({ platform: "win32" });
    c.proc.noBreak = true;
    c.start();
    c.proc.emit("SIGBREAK", "SIGBREAK");
    assert.equal(c.proc.exitCode, 128 + (constants.signals.SIGBREAK ?? 1), "exits when the signal can't be re-raised");
  });

  test("a thrown error still restores the terminal", () => {
    const url = new URL("../dist/index.js", import.meta.url).href;
    const script = `
      import { EventEmitter } from "node:events";
      import fs from "node:fs";
      import { Terminal } from ${JSON.stringify(url)};
      const input = Object.assign(new EventEmitter(), { setRawMode() {}, resume() {}, pause() {} });
      const output = Object.assign(new EventEmitter(), { write: (s) => fs.writeSync(1, s) });
      new Terminal({ input, output, platform: "linux" }).start(() => {});
      fs.writeSync(1, "<started>");
      throw new Error("boom");`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { windowsHide: true, encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /boom/);
    assert.ok(r.stdout.endsWith("<started>" + modes("linux").disable), JSON.stringify(r.stdout));
  });

  test("decodes input, waits for a lone Esc, and joins UTF-8 split across reads", (ctx) => {
    ctx.mock.timers.enable({ apis: ["setTimeout"] });
    const t = setup({ escTimeout: 5 });
    t.start();
    const zhong = Buffer.from("中");
    t.input.emit("data", zhong.subarray(0, 1));
    t.input.emit("data", zhong.subarray(1));
    t.input.emit("data", Buffer.from("\x1b"));
    assert.deepEqual(
      t.events.map((e) => e.name),
      ["中"],
    );
    ctx.mock.timers.tick(4);
    assert.deepEqual(
      t.events.map((e) => e.name),
      ["中"],
    );
    ctx.mock.timers.tick(1);
    assert.deepEqual(
      t.events.map((e) => e.name),
      ["中", "escape"],
    );
    t.term.stop();
  });

  test("escDecided: waits for a lone Esc to be handed out, and for nothing else", async (ctx) => {
    ctx.mock.timers.enable({ apis: ["setTimeout"] });
    const t = setup({ escTimeout: 5 });
    t.start();
    await t.term.escDecided();
    t.input.emit("data", "a");
    await t.term.escDecided();
    t.input.emit("data", "\x1b");
    let names;
    const decided = t.term.escDecided().then(() => (names = t.events.map((e) => e.name)));
    await Promise.resolve();
    assert.equal(names, undefined);
    ctx.mock.timers.tick(5);
    await decided;
    assert.deepEqual(names, ["a", "escape"]);
    t.input.emit("data", "\x1b");
    const stopped = t.term.escDecided();
    t.term.stop();
    await stopped;
    t.start();
    await t.term.escDecided();
    t.input.emit("data", "b");
    assert.equal(t.events.at(-1).name, "b", "the half-read Esc from before is gone");
    t.term.stop();
  });

  test("paste bursts are detected with a timer", (ctx) => {
    ctx.mock.timers.enable({ apis: ["setTimeout", "Date"] });
    const t = setup({ pasteInterval: 5 });
    t.start();
    t.input.emit("data", "one\rtwo");
    assert.deepEqual(t.events, []);
    ctx.mock.timers.tick(30);
    assert.deepEqual(t.events, [{ kind: "paste", text: "one\ntwo" }]);
    t.term.stop();
  });

  test("a bracketed paste cut off before its end marker is delivered after a timeout", (ctx) => {
    ctx.mock.timers.enable({ apis: ["setTimeout"] });
    const t = setup({ pasteTimeout: 500 });
    t.start();
    t.input.emit("data", "\x1b[200~lost the end");
    ctx.mock.timers.tick(499);
    assert.deepEqual(t.events, []);
    ctx.mock.timers.tick(1);
    assert.deepEqual(t.events, [{ kind: "paste", text: "lost the end" }]);
    t.input.emit("data", "q");
    assert.deepEqual(t.events.at(-1).name, "q", "keys are keys again");
    t.term.stop();
  });

  test("resize is reported and sizes come from the output", () => {
    const t = setup();
    let n = 0;
    t.start(() => n++);
    t.output.columns = 50;
    t.output.emit("resize");
    assert.equal(n, 1);
    assert.equal(t.term.columns, 50);
    assert.equal(t.term.rows, 24);
    t.term.stop();
  });

  test("queryBackground reads OSC 11, and gives up at the DA1 answer", async () => {
    const t = setup();
    t.start();
    const light = t.term.queryBackground({}, 1000);
    assert.ok(t.output.written.endsWith("\x1b]11;?\x1b\\\x1b[c"));
    t.input.emit("data", "\x1b]11;rgb:ffff/ffff/ffff\x1b\\\x1b[?62;c");
    assert.equal(await light, "light");
    const none = t.term.queryBackground({}, 1000);
    const started = Date.now();
    t.input.emit("data", "\x1b[?1;2c");
    assert.equal(await none, undefined);
    assert.ok(Date.now() - started < 500);
    assert.deepEqual(t.events, [], "replies never reach the key handler");
    t.term.stop();
    const conhost = setup({ platform: "win32" });
    conhost.start();
    assert.equal(await conhost.term.queryBackground({}, 1000), undefined);
    assert.ok(!conhost.output.written.includes("]11;?"), "no query on conhost");
    conhost.term.stop();
  });

  test("the keyboard query: kitty or modifyOtherKeys replies mean enhanced, DA1 alone legacy", () => {
    for (const [reply, want] of [
      ["\x1b[?1u\x1b[?62;c", "enhanced"],
      ["\x1b[>4;2m\x1b[?62;c", "enhanced"],
      ["\x1b[?0u\x1b[>4;0m\x1b[?62;c", "legacy"],
      ["\x1b[?62;c", "legacy"],
      ["", "unknown"],
    ]) {
      const t = setup();
      t.start();
      t.term.queryKeyboard();
      assert.ok(t.output.written.endsWith("\x1b[?u\x1b[?4m\x1b[c"));
      if (reply) t.input.emit("data", reply);
      assert.equal(t.term.keyboard, want, JSON.stringify(reply));
      assert.deepEqual(t.events, []);
      t.term.stop();
    }
    const k = setup();
    k.start();
    k.input.emit("data", "\x1b[13;5u");
    assert.equal(k.term.keyboard, "enhanced", "a CSI u key is proof enough");
    k.term.stop();
  });

  test("on Windows the input itself tells: records are enhanced, plain bytes legacy", () => {
    const a = setup({ platform: "win32" });
    a.start();
    a.term.queryKeyboard();
    assert.equal(a.output.written, modes("win32").enable, "no query on Windows");
    assert.equal(a.term.keyboard, "unknown");
    a.input.emit("data", "\x1b[65;30;97;1;0;1_");
    assert.equal(a.term.keyboard, "enhanced");
    const b = setup({ platform: "win32" });
    b.start();
    b.input.emit("data", "a");
    assert.equal(b.term.keyboard, "legacy");
    a.term.stop();
    b.term.stop();
  });
});
