import assert from "node:assert/strict";
import { test } from "node:test";
import { runAfter } from "../dist/modes/run-after.js";

/** A run that yields what it is sent, up to an interrupt. */
function echoing(sent = []) {
  let over;
  const result = new Promise((done) => (over = done));
  return {
    sent,
    send: (input) => (sent.push(input), input.type === "interrupt" && over("interrupted")),
    result,
    async *[Symbol.asyncIterator]() {
      await result;
      yield* sent;
    },
  };
}
const steer = (content) => ({ type: "steer", content });

test("what is sent before the start reaches the run in order, once it starts", async () => {
  let open;
  const inner = echoing();
  const run = runAfter(new Promise((done) => (open = done)), () => inner);
  run.send(steer("a"));
  run.send(steer("b"));
  assert.deepEqual(inner.sent, []);
  open();
  const seen = (async () => {
    const all = [];
    for await (const e of run) all.push(e);
    return all;
  })();
  await new Promise(setImmediate);
  assert.deepEqual(inner.sent, [steer("a"), steer("b")]);
  run.send(steer("c"));
  run.send({ type: "interrupt" });
  assert.deepEqual(await seen, [steer("a"), steer("b"), steer("c"), { type: "interrupt" }]);
  assert.equal(await run.result, "interrupted");
});

test("an early message that the run refuses is left out and told of, and the run goes on", async () => {
  const refused = [];
  const inner = echoing();
  const { send } = inner;
  inner.send = (input) => {
    if (input.content === "gone") throw new Error("no such skill");
    send(input);
  };
  let open;
  const run = runAfter(
    new Promise((done) => (open = done)),
    () => inner,
    (index, err) => refused.push([index, err.message]),
  );
  for (const s of ["a", "gone", "b"]) run.send(steer(s));
  open();
  await new Promise(setImmediate);
  run.send({ type: "interrupt" });
  assert.equal(await run.result, "interrupted");
  assert.deepEqual(inner.sent, [steer("a"), steer("b"), { type: "interrupt" }]);
  assert.deepEqual(refused, [[1, "no such skill"]]);
});

test("an interrupt ends the wait", async () => {
  const run = runAfter(new Promise(() => {}), () => echoing());
  run.send({ type: "interrupt" });
  assert.equal(await run.result, "interrupted");
});

test("a start that throws is thrown to whoever reads the run, and is no unhandled rejection", async () => {
  const run = runAfter(Promise.resolve(), () => {
    throw new Error("no such skill");
  });
  await assert.rejects(async () => {
    for await (const _ of run);
  }, /no such skill/);
});
