// The MCP servers that fail at the start are said once each.
import assert from "node:assert/strict";
import { test } from "node:test";
import { reportFailures } from "../dist/modes/mcp-failures.js";

test("each server is said when it fails, once, and none after the start", async () => {
  const states = { bad: { state: "failed", error: "url is\u200b\r\n  missing\n" }, slow: { state: "connecting" }, good: { state: "ready" } };
  const listeners = new Set();
  const hub = {
    status: () => Object.entries(states).map(([name, s]) => ({ name, ...s })),
    onChange: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
  };
  const change = (name, state) => {
    states[name] = state;
    for (const fn of listeners) fn();
  };
  const said = [];
  let end;
  reportFailures(hub, new Promise((resolve) => (end = resolve)), (text) => said.push(text));
  assert.deepEqual(said, ["the MCP server bad did not start; its error: url is\\u200b missing"]);
  change("slow", { state: "failed", error: "x".repeat(300) });
  change("good", { state: "disconnected" });
  assert.deepEqual(said.slice(1), [`the MCP server slow did not start; its error: ${"x".repeat(200)}…`]);
  end();
  await new Promise(setImmediate);
  change("late", { state: "failed", error: "later" });
  assert.equal(said.length, 2);
});
