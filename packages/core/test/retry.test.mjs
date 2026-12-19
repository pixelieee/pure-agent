// How often, and after how long, a model turn is sent again (packages/core/src/retry.ts).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { pause, TurnRetries } from "../dist/retry.js";

const failure = (o = {}) => Object.assign(new Error("x"), { retryable: true, ...o });
/** The waits until it gives up. */
const waits = (...errors) => {
  const r = new TurnRetries();
  const out = [];
  for (let i = 0; ; i++) {
    const ms = r.next(errors[i % errors.length]);
    if (ms === undefined) return out;
    out.push(ms);
  }
};

describe("turn retries", () => {
  test("ten, backing off from half a second to ten, with jitter", () => {
    const got = waits(failure());
    const full = [500, 1000, 2000, 4000, 8000, 10_000, 10_000, 10_000, 10_000, 10_000];
    assert.equal(got.length, full.length);
    for (const [i, ms] of got.entries()) assert.ok(ms >= full[i] / 2 && ms <= full[i], `${i}: ${ms}`);
  });

  test("two after a timeout, which has already waited minutes; other failures keep their own count", () => {
    assert.equal(waits(failure({ code: "ANSWER_TIMEOUT" })).length, 2);
    assert.equal(waits(failure({ code: "STREAM_STALLED" }), failure({ code: "ANSWER_TIMEOUT" })).length, 2);
    assert.equal(waits(failure({ code: "STREAM_STALLED" }), failure()).length, 4);
  });

  test("none for a failure that is not transient", () => {
    assert.deepEqual(waits(new Error("bad key")), []);
    assert.deepEqual(waits(undefined), []);
  });

  test("an abort ends the wait", async () => {
    const ctrl = new AbortController();
    const waiting = pause(60_000, ctrl.signal);
    ctrl.abort();
    await waiting;
    await pause(60_000, ctrl.signal);
  });
});
