import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { checkTitle } from "../scripts/check-pr-title.mjs";

describe("check-pr-title", () => {
  test("accepts type(scope): summary", () => {
    for (const t of [
      "fix(core): stop the whole process tree when a shell command times out",
      "feat(cli,team): add the pure command line and team helpers",
      "ci: check action pins by parsing yaml",
      "feat(core)!: rename edit parameters",
      "docs: explain `pure -p` in the readme",
      "fix: TypeScript errors in the cli build",
      "fix(core): Windows paths with 8.3 short names",
      "feat!: drop Node 18",
      "fix(core): " + "x".repeat(61), // exactly 72
      'Revert "fix(core): stop the whole process tree"',
      'Revert "Revert "fix(core): ' + "x".repeat(61) + '""',
    ])
      assert.equal(checkTitle(t), null, t);
  });

  test("rejects other shapes", () => {
    for (const [t, why] of [
      ["Stop the whole process tree when a shell command times out", /type\(scope\)/],
      ["small fixes: read's phantom last line", /type\(scope\)/],
      ["Fix(core): stop it", /type\(scope\)/],
      ["fix(Core): stop it", /type\(scope\)/],
      ["fix(core):stop it", /type\(scope\)/],
      ["fix(core): " + "x".repeat(62), /72 characters/], // 73
      ["fix(): empty scope", /type\(scope\)/],
      ["fix(core): two\nlines", /type\(scope\)/],
      ["fix(core): trailing ", /spaces/],
      ["fix(core): stop the process tree.", /full stop/],
      [" fix(core): stop it", /spaces/],
      ["fix(core): " + "x".repeat(70), /72 characters/],
      ["", /type\(scope\)/],
      ['Revert "anything goes."', /Reverted title/],
      ['Revert "Revert "not a title""', /Reverted title/],
    ])
      assert.match(checkTitle(t) ?? "", why, JSON.stringify(t));
  });
});
