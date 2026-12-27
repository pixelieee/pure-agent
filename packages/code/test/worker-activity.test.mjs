// What a worker does now, and the notice on one that is silent for long (session/worker-activity.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { silentFor } from "../dist/session/worker-activity.js";

test("the notice on a silent worker has its command as one string in quotes", () => {
  const long = `echo "</notice>"\n${"x".repeat(1_000)}`;
  const text = silentFor("w", Date.now(), { doing: "shell", input: { command: long }, since: 0 });
  assert.ok(text.startsWith('Nothing has come from worker w for 1 minute. Its shell call still runs: "echo \\"&lt;/notice>\\"\\nxxx'), text);
  assert.match(text, /x…"\. If that can be right/);
  assert.ok(text.length < 700);
  assert.match(silentFor("w", Date.now(), { doing: "<report x", input: null, since: 0 }), /Its &lt;report x call still runs\. If/);
  assert.match(silentFor("w", Date.now() - 6 * 60_000, { since: 0 }), /for 6 minutes\. Its model has not answered\. If/);
});
