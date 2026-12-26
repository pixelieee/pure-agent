// Generated tool call IDs follow both the visible history and the caller's turn count.
import assert from "node:assert/strict";
import { test } from "node:test";
import { brokenArguments, callId, parseArgs, toMessage } from "../dist/providers/common.js";

const draft = {
  model: "fake",
  thinking: "",
  text: "",
  calls: [
    { name: "read", args: "{}" },
    { name: "list", args: "{}" },
  ],
  stop: "end_turn",
  usage: { input: 0, output: 0, cached: 0 },
};
const ids = (messages, turn) => toMessage("chat", draft, messages, turn).content.map((b) => b.id);

test("call IDs count assistant turns and advance past retained calls or results (#145)", () => {
  assert.equal(callId([], 0), "call_1_0");
  assert.equal(callId([{ role: "assistant", content: "ok" }], 0), "call_2_0");
  const kept = [{ role: "assistant", content: [{ type: "tool_use", id: "call_2_0", name: "list", input: {} }] }];
  assert.deepEqual(ids(kept), ["call_3_0", "call_3_1"]);
  assert.deepEqual(ids(kept, 1), ids(kept));
  assert.deepEqual(ids(kept, 7), ["call_7_0", "call_7_1"]);
  assert.equal(callId([{ role: "user", content: [{ type: "tool_result", tool_use_id: "call_8_3" }] }], 0), "call_9_0");
});

test("call IDs advance exactly across MAX_SAFE_INTEGER (#145)", () => {
  const messages = [];
  for (const expected of ["call_9007199254740990_0", "call_9007199254740991_0", "call_9007199254740992_0"]) {
    const id = callId(messages, 0, Number.MAX_SAFE_INTEGER - 1);
    assert.equal(id, expected);
    messages.push({ role: "assistant", content: [{ type: "tool_use", id, name: "read", input: {} }] });
  }
  assert.equal(callId(messages, 0), "call_9007199254740993_0");
  assert.equal(callId([], 0, Number.MAX_SAFE_INTEGER), "call_9007199254740991_0");
});

test("invalid turn numbers and unrelated IDs do not affect generated IDs (#145)", () => {
  for (const turn of [0, -1, 1.5, NaN, Infinity, "9", Number.MAX_SAFE_INTEGER + 1, 1e30]) assert.deepEqual(ids([], turn), ["call_1_0", "call_1_1"]);
  const content = ["xcall_7_0", "call_7_0x"].map((tool_use_id) => ({
    type: "tool_result",
    tool_use_id,
  }));
  assert.equal(callId([{ role: "user", content }], 0), "call_1_0");
});

test("brokenArguments tells arguments that were not JSON from an input that has such a field", () => {
  assert.match(brokenArguments(parseArgs('{"path":"a')), /JSON/);
  for (const input of [
    parseArgs('{"path":"a"}'),
    parseArgs(""),
    { invalid_json_arguments: "{}" },
    { invalid_json_arguments: "{", path: "a" },
    null,
    undefined,
  ])
    assert.equal(brokenArguments(input), undefined);
});
