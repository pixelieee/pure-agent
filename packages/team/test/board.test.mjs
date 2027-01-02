// Races, expiry and verification against host-owned tool records.
import assert from "node:assert/strict";
import { test } from "node:test";
import { EvidenceBoard } from "@pure-agent/team";

const record = { command: "npm test", output: "ok 1 - read\n" };
const entry = { ref: "run/1", command: "npm test", excerpt: "1 - read" };

test("only one contender wins per task and an old claim cannot submit or release", async () => {
  let now = 10;
  const board = new EvidenceBoard(
    () => record,
    () => now,
  );
  const claims = await Promise.all(["a", "b"].map((name) => Promise.resolve().then(() => board.claim("test", name, 5))));
  const winners = claims.filter(Boolean);
  assert.equal(winners.length, 1);
  const [first] = winners;
  assert.equal(first.expiresAt, 15);
  assert.ok(board.claim("other", "b", 5));
  const stale = () => {
    assert.throws(() => board.submit(first, entry), /stale/);
    assert.throws(() => board.release(first), /stale/);
  };
  now = 15;
  stale();
  const second = board.claim("test", "b", 5);
  assert.equal(second.holder, "b");
  assert.notEqual(second.leaseId, first.leaseId);
  stale();
  board.submit(second, entry);
  board.release(second);
  assert.throws(() => board.release(second), /stale/);
  assert.deepEqual(board.evidence("test"), [entry]);
});

test("the board accepts only commands and verbatim excerpts from a readable record", () => {
  const board = new EvidenceBoard((ref) => (ref === entry.ref ? record : undefined));
  const lease = board.claim("test", "a", 10000);
  for (const extra of [{ comment: "looks good" }, { ref: "missing" }, { command: "ls" }, { excerpt: "passed" }, { excerpt: "" }]) {
    assert.throws(() => board.submit(lease, { ...entry, ...extra }), /Expected only|Cannot verify/);
  }
  assert.throws(() => board.submit(lease, "looks good"), /Expected only/);
  assert.deepEqual(board.evidence("test"), []);
});
