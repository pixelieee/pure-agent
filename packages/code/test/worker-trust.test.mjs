// What a swarm's lead lets its workers run of the project's (config/worker-trust.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseWorkerTrust } from "../dist/config/worker-trust.js";

test("the hashes come through; anything else trusts nothing", () => {
  assert.deepEqual(parseWorkerTrust('{"mcp":["a",1],"hooks":["b"]}'), { mcp: ["a"], hooks: ["b"] });
  for (const text of [undefined, "", "true", "{", "[]", '{"mcp":true,"hooks":"b"}'])
    assert.deepEqual(parseWorkerTrust(text), { mcp: [], hooks: [] }, text);
});
