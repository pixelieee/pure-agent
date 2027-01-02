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

  test("readLog: a call without a result gets one that says it may have run", () => {
    const log = [user, calls("a", "b"), result("a"), approval];
    const lost = { type: "tool_result", id: "b", name: "x", output: LOST_RESULT, isError: true };
    assert.deepEqual(readLog(toJSONL(log)), [...log, lost]);
    assert.deepEqual(readLog(toJSONL([...log, lost])), [...log, lost], "once");
  });

  test("readLog: a lost call of a deferred tool has the tool's name, as its result would have had", () => {
    const lost = (name, input) => {
      const turn = { type: "model_response", message: { stop_reason: "tool_use", content: [{ type: "tool_use", id: "a", name, input }] } };
      const { type, id, name: logged, output, isError } = readLog(toJSONL([user, turn])).at(-1);
      assert.deepEqual([type, id, output, isError], ["tool_result", "a", LOST_RESULT, true]);
      return logged;
    };
    assert.equal(lost("tool_call", { name: "mcp__s__write", arguments: {} }), "mcp__s__write");
    assert.equal(lost("write", { name: "x" }), "write");
    for (const input of [{}, { name: 1 }, null, "x"]) assert.equal(lost("tool_call", input), "tool_call");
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
