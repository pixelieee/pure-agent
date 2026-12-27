// The calls of a log that have no result, and reading a log that ends in the middle of a step.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { toJSONL } from "@pure-agent/core";
import { LOST_RESULT, lastCalls, readLog } from "../dist/session/saved-log.js";

const user = { type: "user", content: "go" };
const calls = (...ids) => ({
  type: "model_response",
  message: { stop_reason: "tool_use", content: ids.map((id) => ({ type: "tool_use", id, name: "x", input: {} })) },
});
const result = (id) => ({ type: "tool_result", id, name: "x", output: "o", isError: false });
const approval = { type: "approval", id: "b", allow: true };

describe("saved logs", () => {
  test("lastCalls: the calls of the last turn, those without a result, and those nobody has decided on", () => {
    const ids = (log) => Object.values(lastCalls(log)).map((l) => l.map((c) => c.id).join());
    assert.deepEqual(ids([]), ["", "", ""]);
    assert.deepEqual(ids([user]), ["", "", ""]);
    assert.deepEqual(ids([user, calls("a", "b")]), ["a,b", "a,b", "a,b"]);
    assert.deepEqual(ids([user, calls("a", "b"), approval]), ["a,b", "a,b", "a"]);
    assert.deepEqual(ids([user, calls("a", "b"), result("a"), approval]), ["a,b", "b", ""]);
    assert.deepEqual(ids([user, calls("a", "b"), result("a"), approval, result("b")]), ["a,b", "", ""]);
    assert.deepEqual(ids([user, calls("a"), result("a"), calls("b")]), ["b", "b", "b"]);
    assert.deepEqual(ids([user, calls("a", "a"), result("a")]), ["a,a", "a", "a"], "an id used twice");
    assert.deepEqual(ids([user, calls("b", "b"), approval]), ["b,b", "b,b", "b"], "an id used twice, one of them decided");
    const refused = { type: "model_response", message: { ...calls("a").message, stop_reason: "refusal" } };
    assert.deepEqual(ids([user, refused, { type: "done" }]), ["", "", ""], "a refused call is never answered");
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
