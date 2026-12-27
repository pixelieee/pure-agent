// The calls of a log that have no result, and reading a log that ends in the middle of a step.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { toJSONL } from "@pure-agent/core";
import { LOST_RESULT, openCalls, readLog } from "../dist/session/saved-log.js";

const user = { type: "user", content: "go" };
const calls = (...ids) => ({
  type: "model_response",
  message: { stop_reason: "tool_use", content: ids.map((id) => ({ type: "tool_use", id, name: "x", input: {} })) },
});
const result = (id) => ({ type: "tool_result", id, name: "x", output: "o", isError: false });
const approval = { type: "approval", id: "b", allow: true };

describe("saved logs", () => {
  test("openCalls: the calls of the last turn without a result", () => {
    const ids = (log) =>
      openCalls(log)
        .map((c) => c.id)
        .join();
    assert.equal(ids([]), "");
    assert.equal(ids([user]), "");
    assert.equal(ids([user, calls("a", "b")]), "a,b");
    assert.equal(ids([user, calls("a", "b"), approval]), "a,b");
    assert.equal(ids([user, calls("a", "b"), result("a"), approval]), "b");
    assert.equal(ids([user, calls("a", "b"), result("a"), approval, result("b")]), "");
    assert.equal(ids([user, calls("a"), result("a"), calls("b")]), "b");
    assert.equal(ids([user, calls("a", "a"), result("a")]), "a", "an id used twice");
    const refused = { type: "model_response", message: { ...calls("a").message, stop_reason: "refusal" } };
    assert.equal(ids([user, refused, { type: "done" }]), "", "a refused call is never answered");
  });

  test("openCalls and readLog: duplicate ids match by tool name before falling back to id", () => {
    const turn = (content, stop_reason = "tool_use") => ({ type: "model_response", message: { stop_reason, content } });
    const call = (id, name, input = {}) => ({ type: "tool_use", id, name, input });
    const res = (id, name, output = "Permission denied", isError = true) => ({ type: "tool_result", id, name, output, isError });

    // A later call rejected during approval is logged before an earlier approved call runs.
    const deniedLater = [user, turn([call("1", "write"), call("1", "edit")]), res("1", "edit")];
    assert.deepEqual(
      openCalls(deniedLater).map((c) => [c.id, c.name]),
      [["1", "write"]],
    );
    const recovered = readLog(toJSONL(deniedLater));
    assert.deepEqual(recovered.at(-1), { type: "tool_result", id: "1", name: "write", output: LOST_RESULT, isError: true });
    assert.deepEqual(readLog(toJSONL(recovered)), recovered, "idempotent after recovery");

    // Deferred tool_call results are logged under the inner tool name unless the wrapper is invalid or cut off.
    const deferredDenied = [
      user,
      turn([call("1", "tool_call", { name: "mcp__s__write", arguments: {} }), call("1", "tool_call", { name: "mcp__s__delete", arguments: {} })]),
      res("1", "mcp__s__delete"),
    ];
    assert.deepEqual(
      openCalls(deferredDenied).map((c) => c.input.name),
      ["mcp__s__write"],
    );
    const recoveredDeferred = readLog(toJSONL(deferredDenied));
    assert.deepEqual(recoveredDeferred.at(-1), { type: "tool_result", id: "1", name: "mcp__s__write", output: LOST_RESULT, isError: true });
    assert.deepEqual(readLog(toJSONL(recoveredDeferred)), recoveredDeferred, "idempotent for deferred tool_call");

    const invalidWrapper = [
      user,
      turn([call("1", "tool_call", { name: "mcp__s__write" }), call("1", "tool_call", { bad: true })]),
      res("1", "tool_call", "Invalid input"),
    ];
    assert.deepEqual(
      openCalls(invalidWrapper).map((c) => c.input.name),
      ["mcp__s__write"],
    );

    // Non-object arguments fail tool_call wrapper validation so ToolRunner logs the result under "tool_call".
    for (const badArgs of [["not-an-object"], null, "text"]) {
      const invalidArgs = [
        user,
        turn([call("1", "tool_call", { name: "mcp__s__write" }), call("1", "tool_call", { name: "mcp__s__delete", arguments: badArgs })]),
        res("1", "tool_call", "Invalid input"),
      ];
      assert.deepEqual(
        openCalls(invalidArgs).map((c) => c.input.name),
        ["mcp__s__write"],
      );
    }

    // A literal-name result ("tool_call") still binds to the tool_call block even when another call shares the id earlier.
    const literalToolCall = [user, turn([call("1", "write"), call("1", "tool_call", { name: "mcp__s__delete" })]), res("1", "tool_call")];
    assert.deepEqual(
      openCalls(literalToolCall).map((c) => c.name),
      ["write"],
    );

    // Both truncation stop reasons keep a trailing tool_call unwrapped, including after rejected structured_output calls are stripped.
    for (const reason of ["max_tokens", "model_context_window_exceeded"]) {
      const cutTrailing = [
        user,
        turn(
          [call("1", "tool_call", { name: "mcp__s__write", arguments: {} }), call("1", "tool_call", { name: "mcp__s__delete", arguments: {} })],
          reason,
        ),
        res("1", "tool_call", "Tool input was cut off at max_tokens."),
      ];
      assert.deepEqual(
        openCalls(cutTrailing).map((c) => c.input.name),
        ["mcp__s__write"],
      );
      assert.equal(readLog(toJSONL(cutTrailing)).at(-1).name, "mcp__s__write");

      const withStructured = [
        user,
        turn(
          [
            call("1", "tool_call", { name: "mcp__s__write", arguments: {} }),
            call("1", "tool_call", { name: "mcp__s__delete", arguments: {} }),
            call("1", "structured_output", { ok: true }),
          ],
          reason,
        ),
        res("1", "structured_output", "Call structured_output on its own, in a turn of its own, once the other tools are done."),
        res("1", "tool_call", "Tool input was cut off at max_tokens."),
      ];
      assert.deepEqual(
        openCalls(withStructured).map((c) => c.input.name),
        ["mcp__s__write"],
      );
      assert.equal(readLog(toJSONL(withStructured)).at(-1).name, "mcp__s__write");

      // Without an output schema, trailing structured_output is the cut call itself and earlier tool_call stays unwrapped.
      const withoutSchema = [
        user,
        turn(
          [
            call("1", "tool_call", { name: "mcp__s__write", arguments: {} }),
            call("1", "tool_call", { name: "mcp__s__delete", arguments: {} }),
            call("1", "structured_output", { ok: true }),
          ],
          reason,
        ),
        res("1", "structured_output", "Tool input was cut off at max_tokens."),
        res("1", "mcp__s__delete"),
      ];
      assert.deepEqual(
        openCalls(withoutSchema).map((c) => c.input.name),
        ["mcp__s__write"],
      );
      assert.equal(readLog(toJSONL(withoutSchema)).at(-1).name, "mcp__s__write");

      // A cut trailing tool_call that never got a result gets LOST_RESULT under its literal "tool_call" name.
      const cutUnanswered = [user, turn([call("1", "tool_call", { name: "mcp__s__write", arguments: {} })], reason)];
      const recoveredCut = readLog(toJSONL(cutUnanswered));
      assert.deepEqual(recoveredCut.at(-1), { type: "tool_result", id: "1", name: "tool_call", output: LOST_RESULT, isError: true });
      assert.deepEqual(readLog(toJSONL(recoveredCut)), recoveredCut, "idempotent for cut trailing tool_call");
    }

    // A result whose name no longer matches any call still closes its id by fallback.
    assert.deepEqual(openCalls([user, turn([call("1", "write")]), res("1", "renamed", "ok", false)]), []);
  });

  test("readLog: a call without a result gets one that says it may have run", () => {
    const log = [user, calls("a", "b"), result("a"), approval];
    const lost = { type: "tool_result", id: "b", name: "x", output: LOST_RESULT, isError: true };
    assert.deepEqual(readLog(toJSONL(log)), [...log, lost]);
    assert.deepEqual(readLog(toJSONL([...log, lost])), [...log, lost], "once");
  });

  test("readLog: a cut last line goes; other damage is an error", () => {
    const read = (text) => {
      let cut = false;
      return [readLog(text, () => (cut = true)).length, cut];
    };
    const text = toJSONL([user, calls("a"), result("a"), calls("b", "c"), result("b"), result("c")]);
    assert.deepEqual(read(text), [6, false]);
    assert.deepEqual(read(text.slice(0, -1)), [6, false], "only the final newline is missing");
    assert.deepEqual(read(text.slice(0, -4)), [6, true], "the last result: lost");
    assert.deepEqual(read(toJSONL([user, calls("a"), result("a"), calls("b")])), [5, false], "ended while a call ran");
    assert.deepEqual(read(""), [0, false]);
    assert.throws(() => readLog("{\n" + text));
    assert.throws(() => readLog(text + "{\n"));
    assert.throws(() => readLog(toJSONL([user]).slice(0, -4)), "nothing would be left");
  });
});
