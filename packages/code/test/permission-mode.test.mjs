// What each permission mode does with a call (modes/permission-mode.ts), for the TUI and --rpc alike.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { decide, SAFE_MODES, taskIn } from "../dist/modes/permission-mode.js";

describe("permission modes", () => {
  const refused = { deny: "plan mode: propose the change instead" };
  const command = { deny: decide("plan", "exec", undefined, false).deny };

  test("each mode: a read, a write, a command, and a write that a hook asks about", () => {
    const row = (mode) => [decide(mode, "read"), decide(mode, "write"), decide(mode, "exec"), decide(mode, "write", "protected")];
    assert.deepEqual(row("ask"), [true, "ask", "ask", "ask"]);
    assert.deepEqual(row("accept-edits"), [true, true, "ask", "ask"]);
    assert.deepEqual(row("plan"), [true, refused, refused, refused]);
    assert.deepEqual(row("auto"), [true, true, true, "ask"]);
    assert.deepEqual(row("yolo"), [true, true, true, "ask"], "with --yolo the protected-paths hook itself is off");
  });

  test("a command that only reads runs in plan mode, but not when a hook asks about it; the other modes go by the permission", () => {
    assert.equal(decide("plan", "exec", undefined, true), true);
    assert.match(command.deny, /^plan mode: propose the change instead \(the only commands that run are/);
    assert.deepEqual(decide("plan", "exec", "why", true), refused);
    assert.equal(decide("ask", "exec", undefined, true), "ask");
  });

  test("a read that a hook asks about is asked, or refused in plan mode", () => {
    assert.equal(decide("auto", "read", "why"), "ask");
    assert.deepEqual(decide("plan", "read", "why"), refused);
  });

  test("only plan mode adds to the task; yolo is not among the modes a client may set", () => {
    assert.equal(taskIn("auto", "go"), "go");
    assert.deepEqual(
      taskIn("plan", "go").map((b) => b.text.slice(0, 16)),
      ["go", "(Plan mode is on"],
    );
    assert.deepEqual(SAFE_MODES, ["ask", "accept-edits", "plan", "auto"]);
  });
});
