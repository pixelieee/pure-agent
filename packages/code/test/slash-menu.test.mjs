// The entries of the slash menu (modes/interactive/slash-menu.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMANDS } from "../dist/commands/index.js";
import { closestOf } from "../dist/common/closest.js";
import { menuEntries } from "../dist/modes/interactive/slash-menu.js";

test("the commands, then the skills that a user can run, on one line and without control characters", () => {
  const entries = menuEntries([
    { name: "deploy", description: "Ship\n  it\x1b[2J", userInvocable: true },
    { name: "for-the-model", description: "x", userInvocable: false },
    { name: "odd\x1b[2J", description: "x" },
  ]);
  assert.deepEqual(
    entries.slice(0, COMMANDS.length).map((e) => e.name),
    COMMANDS.map((c) => c.name),
  );
  const [skill, ...more] = entries.slice(COMMANDS.length);
  assert.equal(skill.name, "skill:deploy");
  assert.match(skill.description, /^Ship it/);
  assert.ok(!skill.description.includes("\x1b"));
  assert.deepEqual(more, []);
});

test("closestOf: a prefix, else at most 2 edits; capitals make no difference", () => {
  const names = ["deploy", "good", "review-pr"];
  assert.equal(closestOf("Good", names), "good");
  assert.equal(closestOf("rev", names), "review-pr");
  assert.equal(closestOf("delpoy", names), "deploy");
  assert.equal(closestOf("zzzz", names), undefined);
  assert.equal(closestOf("", names), undefined);
});
