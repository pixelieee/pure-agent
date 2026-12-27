// Changing the user's own hooks in config.json (config/hook-file.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { defaultHookShell } from "@pure-agent/core";
import { enableHook, removeHook, saveHook } from "../dist/config/hook-file.js";
import { loadHooks, ownId } from "../dist/config/hooks.js";

/** A home whose config.json holds this. */
function home(raw) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pure-hook-file-"));
  const file = path.join(dir, "config.json");
  fs.writeFileSync(file, JSON.stringify(raw));
  return { dir, read: () => JSON.parse(fs.readFileSync(file, "utf8")), ids: () => loadHooks(dir, dir).map(ownId) };
}
const entry = (command, more) => ({ type: "command", command, ...more });

describe("the user's hooks in config.json", () => {
  test("a change keeps the rest of the file: other settings, hooks, groups, and what pure does not know", () => {
    const rest = { Other: 5, PreToolUse: [{ matcher: "Bash", note: 1, hooks: [entry("a", { extra: 1 }), entry("b")] }, "odd"] };
    const h = home({ effort: "low", hooks: { ...rest, Stop: [{ hooks: [entry("c")] }] } });
    const [a, , c] = h.ids();
    saveHook(h.dir, { event: "PreToolUse", matcher: "Bash", command: "a2", timeout: 5 }, a);
    const changed = { ...rest, PreToolUse: [{ matcher: "Bash", note: 1, hooks: [entry("a2", { timeout: 5, extra: 1 }), entry("b")] }, "odd"] };
    assert.deepEqual(h.read(), { effort: "low", hooks: { ...changed, Stop: [{ hooks: [entry("c")] }] } });
    removeHook(h.dir, c);
    assert.deepEqual(h.read(), { effort: "low", hooks: changed }, "no empty group or event is left");
  });

  test("with another event or matcher it moves to a group of its own", () => {
    const h = home({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [entry("a"), entry("b")] }] } });
    saveHook(h.dir, { event: "PreToolUse", matcher: "edit|write", command: "a" }, h.ids()[0]);
    saveHook(h.dir, { event: "Stop", command: "b" }, h.ids()[0]);
    assert.deepEqual(h.read().hooks, { PreToolUse: [{ matcher: "edit|write", hooks: [entry("a")] }], Stop: [{ hooks: [entry("b")] }] });
  });

  test("one that is off stays off when it is changed, unless the change says so", () => {
    const h = home({ hooks: { Stop: [{ hooks: [entry("a")] }] } });
    enableHook(h.dir, h.ids()[0], false);
    saveHook(h.dir, { event: "Stop", command: "b" }, h.ids()[0]);
    assert.deepEqual(h.read().hooks.Stop[0].hooks, [entry("b", { enabled: false })]);
    saveHook(h.dir, { event: "Stop", command: "b", enabled: true }, h.ids()[0]);
    assert.deepEqual(h.read().hooks.Stop[0].hooks, [entry("b")]);
  });

  test("sent back as it was listed it stays in its place, with the matcher as the file has it", () => {
    const raw = { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [entry("a"), entry("b")] }] } };
    const h = home(raw);
    saveHook(h.dir, { event: "PreToolUse", matcher: "shell", command: "a" }, h.ids()[0]);
    assert.deepEqual(h.read(), raw);
  });

  test("of two entries that are the same hook, one is changed", () => {
    const h = home({ hooks: { Stop: [{ hooks: [entry("a"), entry("a", { enabled: false })] }] } });
    saveHook(h.dir, { event: "Stop", command: "b" }, h.ids()[0]);
    assert.deepEqual(h.read().hooks.Stop[0].hooks, [entry("b"), entry("a", { enabled: false })]);
    const other = home({ hooks: { Stop: [{ hooks: [entry("a", { enabled: false }), entry("a")] }] } });
    saveHook(other.dir, { event: "Stop", command: "b" }, other.ids()[0]);
    assert.deepEqual(other.read().hooks.Stop[0].hooks, [entry("a", { enabled: false }), entry("b")], "the one that is on");
  });

  test("on Windows one that would fail in the shell it runs in is refused", { skip: defaultHookShell() !== "bash" }, () => {
    const h = home({});
    const hook = { event: "Stop", command: "cmd /c check.bat" };
    assert.throws(() => saveHook(h.dir, hook), /^Error: not saved: .*write cmd \/\/c, or add "shell": "cmd"$/);
    assert.deepEqual(h.read(), {});
    saveHook(h.dir, { ...hook, shell: "cmd" });
    assert.equal(h.ids().length, 1);
  });

  test("a change goes by the file as another client leaves it meanwhile: whether the hook is on, and its other fields", (t) => {
    const { fsyncSync } = fs;
    for (const event of ["Stop", "PreToolUse"]) {
      const h = home({ hooks: { Stop: [{ hooks: [entry("a", { enabled: false, before: 1 })] }] } });
      const [id] = h.ids();
      let others = 1;
      // While the new file goes to the disk, the other client turns the hook on in the old one.
      const { mock } = t.mock.method(fs, "fsyncSync", (fd) => {
        fsyncSync(fd);
        if (others-- > 0)
          fs.writeFileSync(path.join(h.dir, "config.json"), JSON.stringify({ hooks: { Stop: [{ hooks: [entry("a", { after: 1 })] }] } }));
      });
      saveHook(h.dir, { event, command: "a2" }, id);
      mock.restore();
      assert.deepEqual(h.read().hooks, { [event]: [{ hooks: [entry("a2", { after: 1 })] }] }, event);
    }
  });

  test("the same hook twice, or in a file that is not as it should be, is refused", () => {
    const h = home({ hooks: { Stop: [{ hooks: [entry("a"), entry("b")] }] } });
    const before = h.read();
    const [a] = h.ids();
    assert.throws(() => saveHook(h.dir, { event: "Stop", command: "b" }), /there is the same hook already/);
    assert.throws(() => saveHook(h.dir, { event: "Stop", command: "b" }, a), /there is the same hook already/);
    assert.deepEqual(h.read(), before);
    assert.throws(() => saveHook(home({ hooks: [] }).dir, { event: "Stop", command: "b" }), /"hooks" in .* is not an object; nothing was saved/);
    assert.throws(
      () => saveHook(home({ hooks: { Stop: 1 } }).dir, { event: "Stop", command: "b" }),
      /"hooks\.Stop" in .* is not a list; nothing was saved/,
    );
  });
});
