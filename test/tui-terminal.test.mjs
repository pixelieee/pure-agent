import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { describe, test } from "node:test";
import { modes, Terminal } from "../packages/tui/dist/index.js";

function fakeTty({ columns = 80, rows = 24 } = {}) {
  const input = Object.assign(new EventEmitter(), { isTTY: true, raw: false, resumed: false });
  input.setRawMode = (on) => (input.raw = on);
  input.resume = () => (input.resumed = true);
  input.pause = () => (input.resumed = false);
  const output = Object.assign(new EventEmitter(), { columns, rows, written: "" });
  output.write = (s) => ((output.written += s), true);
  const proc = Object.assign(new EventEmitter(), { pid: 4242, killed: [] });
  proc.kill = (pid, sig) => proc.killed.push([pid, sig]);
  return { input, output, proc };
}
const setup = (opts = {}) => {
  const tty = fakeTty();
  const events = [];
  const term = new Terminal({ input: tty.input, output: tty.output, process: tty.proc, platform: "linux", pasteInterval: 0, ...opts });
  return { ...tty, term, events, start: (onResize) => term.start((e) => events.push(e), onResize) };
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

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

  test("process exit and SIGTERM restore the terminal", () => {
    const a = setup();
    a.start();
    a.proc.emit("exit", 0);
    assert.ok(a.output.written.endsWith(modes("linux").disable));
    const b = setup();
    b.start();
    b.proc.emit("SIGTERM", "SIGTERM");
    assert.ok(b.output.written.endsWith(modes("linux").disable));
    assert.deepEqual(b.proc.killed, [[4242, "SIGTERM"]], "the signal is re-raised once our handler is gone");
    assert.equal(b.proc.listenerCount("SIGTERM"), 0);
  });

  test("a thrown error still restores the terminal", () => {
    const url = new URL("../packages/tui/dist/index.js", import.meta.url).href;
    const script = `
      import { EventEmitter } from "node:events";
      import fs from "node:fs";
      import { Terminal } from ${JSON.stringify(url)};
      const input = Object.assign(new EventEmitter(), { setRawMode() {}, resume() {}, pause() {} });
      const output = Object.assign(new EventEmitter(), { write: (s) => fs.writeSync(1, s) });
      new Terminal({ input, output, platform: "linux" }).start(() => {});
      fs.writeSync(1, "<started>");
      throw new Error("boom");`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /boom/);
    assert.ok(r.stdout.endsWith("<started>" + modes("linux").disable), JSON.stringify(r.stdout));
  });

  test("decodes input, waits for a lone Esc, and joins UTF-8 split across reads", async () => {
    const t = setup({ escTimeout: 5 });
    t.start();
    const zhong = Buffer.from("中");
    t.input.emit("data", zhong.subarray(0, 1));
    t.input.emit("data", zhong.subarray(1));
    t.input.emit("data", Buffer.from("\x1b"));
    assert.deepEqual(t.events.map((e) => e.name), ["中"]);
    await wait(30);
    assert.deepEqual(t.events.map((e) => e.name), ["中", "escape"]);
    t.term.stop();
  });

  test("paste bursts are detected with a timer", async () => {
    const t = setup({ pasteInterval: 5 });
    t.start();
    t.input.emit("data", "one\rtwo");
    assert.deepEqual(t.events, []);
    await wait(30);
    assert.deepEqual(t.events, [{ kind: "paste", text: "one\ntwo" }]);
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
});
