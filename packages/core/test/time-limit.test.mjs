// The limit on how long a piece of work may hold up the program (tools/time-limit.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { within } from "../dist/tools/time-limit.js";

test("work that ends in time gives its value, also none, and what it throws is thrown", () => {
  assert.deepEqual(
    within(1_000, () => "found"),
    { value: "found" },
  );
  assert.deepEqual(
    within(1_000, () => undefined),
    { value: undefined },
  );
  const own = new Error("its own");
  assert.throws(
    () =>
      within(1_000, () => {
        throw own;
      }),
    (err) => err === own,
  );
});

test("work that takes longer is ended, also inside its own try, and the next one is not", () => {
  const endless = () => {
    try {
      for (;;);
    } catch {
      assert.fail("it can't go on after its time");
    }
  };
  assert.equal(within(20, endless), undefined);
  assert.deepEqual(
    within(1_000, () => 1),
    { value: 1 },
  );
});
