// What each permission mode does with a call (modes/permission-mode.ts), for the TUI and --rpc alike.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decide, SAFE_MODES, taskIn } from "../dist/modes/permission-mode.js";

describe("permission modes", () => {
  const refused = { deny: "plan mode: propose the change instead" };
  const command = { deny: decide("plan", "exec", undefined, { onlyReads: false }).deny };

  test("each mode: a read, a write, a command, and a write that a hook asks about", () => {
    const row = (mode) => [decide(mode, "read"), decide(mode, "write"), decide(mode, "exec"), decide(mode, "write", "protected")];
    assert.deepEqual(row("ask"), [true, "ask", "ask", "ask"]);
    assert.deepEqual(row("accept-edits"), [true, true, "ask", "ask"]);
    assert.deepEqual(row("plan"), [true, refused, refused, refused]);
    assert.deepEqual(row("auto"), [true, true, true, "ask"]);
    assert.deepEqual(row("yolo"), [true, true, true, "ask"], "with --yolo the protected-paths hook itself is off");
  });

  test("a command that only reads runs in plan mode, but not when a hook asks about it; the other modes go by the permission", () => {
    assert.equal(decide("plan", "exec", undefined, { onlyReads: true }), true);
    assert.match(command.deny, /^plan mode: propose the change instead \(the only commands that run are/);
    assert.deepEqual(decide("plan", "exec", "why", { onlyReads: true }), refused);
    assert.equal(decide("ask", "exec", undefined, { onlyReads: true }), "ask");
  });

  test("a read that a hook asks about is asked, or refused in plan mode", () => {
    assert.equal(decide("auto", "read", "why"), "ask");
    assert.deepEqual(decide("plan", "read", "why"), refused);
  });

  test("a tool that may ask in plan mode: a question there and never a yes, and no change in the other modes", () => {
    for (const permission of ["write", "exec"])
      for (const hook of [undefined, "why"]) {
        assert.equal(decide("plan", permission, hook, { asksInPlan: true }), "ask");
        for (const mode of ["ask", "accept-edits", "auto", "yolo"])
          assert.equal(decide(mode, permission, hook, { asksInPlan: true }), decide(mode, permission, hook));
      }
    assert.equal(decide("plan", "read", "why", { asksInPlan: true }), "ask");
  });

  test("only plan mode adds to the task; yolo is not among the modes a client may set", () => {
    assert.equal(taskIn("auto", "go", true), "go");
    const note = (readsRun) => {
      const [task, { text }] = taskIn("plan", "go", readsRun);
      assert.equal(task.text, "go");
      return text;
    };
    assert.match(note(true), /^\(Plan mode is on: .* except those that only read files in the working directory: ls, cat,/);
    assert.match(note(false), /^\(Plan mode is on: .* Edits and commands are denied until the user leaves plan mode\.\)$/);
    assert.deepEqual(SAFE_MODES, ["ask", "accept-edits", "plan", "auto"]);
  });
});
