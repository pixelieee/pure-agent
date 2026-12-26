// Where a log can be saved, and reading one whose end is damaged.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { toJSONL } from "@pure-agent/core";
import { readLog, settled } from "../dist/session/saved-log.js";

const user = { type: "user", content: "go" };
const calls = (...ids) => ({
  type: "model_response",
  message: { stop_reason: "tool_use", content: ids.map((id) => ({ type: "tool_use", id, name: "x", input: {} })) },
});
const result = (id) => ({ type: "tool_result", id, name: "x", output: "o", isError: false });
const approval = { type: "approval", id: "b", allow: true };

describe("saved logs", () => {
  test("settled: up to the last point where every call has its result", () => {
    assert.equal(settled([]), 0);
    assert.equal(settled([user]), 1);
    assert.equal(settled([user, calls("a", "b"), result("a"), approval]), 1);
    assert.equal(settled([user, calls("a", "b"), result("a"), approval, result("b")]), 5);
    assert.equal(settled([user, calls("a"), result("a"), calls("b")]), 3);
    const refused = { type: "model_response", message: { ...calls("a").message, stop_reason: "refusal" } };
    assert.equal(settled([user, refused, { type: "done" }]), 3, "a refused call is never answered");
  });

  test("readLog: a cut last line goes, with the step it was in; other damage is an error", () => {
    const read = (text) => {
      let cut = false;
      return [readLog(text, () => (cut = true)).length, cut];
    };
    const text = toJSONL([user, calls("a"), result("a"), calls("b", "c"), result("b"), result("c")]);
    assert.deepEqual(read(text), [6, false]);
    assert.deepEqual(read(text.slice(0, -1)), [6, false], "only the final newline is missing");
    assert.deepEqual(read(text.slice(0, -4)), [3, true]);
    assert.deepEqual(read(toJSONL([user, calls("a"), result("a"), calls("b")])), [3, true], "cut at the end of a line");
    assert.deepEqual(read(""), [0, false]);
    assert.throws(() => readLog("{\n" + text));
    assert.throws(() => readLog(text + "{\n"));
    assert.throws(() => readLog(toJSONL([user]).slice(0, -4)), "nothing would be left");
  });
});
