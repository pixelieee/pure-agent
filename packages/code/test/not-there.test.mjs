// Settings that name something which is not there (config/not-there.ts).
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { notThere } from "../dist/config/not-there.js";

test("a shell and a scheme that do not exist are named; those that do, and settings left out, are not", () => {
  assert.deepEqual(notThere({}), []);
  assert.deepEqual(notThere({ shell: process.execPath, scheme: "dracula" }), []);
  const shell = path.join(path.dirname(process.execPath), "no-such-shell");
  const problems = notThere({ shell, scheme: "no-such-scheme" });
  assert.equal(problems.length, 2);
  assert.ok(problems[0].includes(`there is no ${shell}`));
  assert.match(problems[1], /there is no no-such-scheme \(.*dracula/);
});
