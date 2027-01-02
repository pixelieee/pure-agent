// The limit on how long a piece of work may hold up the program (tools/time-limit.ts).
import assert from "node:assert/strict";
import { test } from "node:test";
import { endsWithin } from "../dist/tools/time-limit.js";

test("work that ends in time is done, and what it throws is thrown", () => {
  let done = 0;
  assert.equal(
    endsWithin(1_000, () => done++),
    true,
  );
  assert.equal(done, 1);
  const own = new Error("its own");
  assert.throws(
    () =>
      endsWithin(1_000, () => {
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
  assert.equal(endsWithin(20, endless), false);
  assert.equal(
    endsWithin(1_000, () => {}),
    true,
  );
});
