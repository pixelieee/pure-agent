// What becomes of messages that a worker ended without reading.
import assert from "node:assert/strict";
import { test } from "node:test";
import { leftover, userAdds, withoutAdded } from "../dist/session/swarm-unread.js";

const user = (text) => ({ text, byUser: true });
const lead = (text) => ({ text, byUser: false });
const end = (over) => ({ stop: "end_turn", unread: [], refused: [], taskRefused: false, started: true, ...over });

test("one that came to its end or to a limit of its task goes on; one that failed, or was stopped, does not", () => {
  for (const stop of ["end_turn", "max_turns", "max_tokens"])
    assert.deepEqual(
      leftover(end({ stop, unread: [lead("x"), user("b")] }), ["a", "b"], true),
      { goOn: true, told: ["a"], later: ["b"], back: [] },
      stop,
    );
  const not = { goOn: false, told: ["a"], later: [], back: ["b"] };
  for (const stop of ["error", "blocked", "refusal", "interrupted"])
    assert.deepEqual(leftover(end({ stop, unread: [user("b")] }), ["a", "b"], true), not, stop);
  assert.deepEqual(leftover(end({ unread: [user("b")] }), ["a", "b"], false), not, "stopped");
});

test("what was written while a hook refused the task goes back, and not what was refused with the task", () => {
  const blocked = end({ stop: "blocked", taskRefused: true, started: false, unread: [user("b")] });
  assert.deepEqual(leftover(blocked, ["a", "b"], true), { goOn: false, told: [], later: [], back: ["b"] });
});

test("of a worker that died before it read its task all goes back, and the lead gets none of it", () => {
  const died = end({ stop: "error", started: false, unread: [user("b")] });
  assert.deepEqual(leftover(died, ["a", "b"], true), { goOn: false, told: [], later: [], back: ["a", "b"] });
});

test("a message that a hook refused is in neither", () => {
  assert.deepEqual(leftover(end({ refused: [user("no")], unread: [user("b")] }), ["a", "no", "b"], false).told, ["a"]);
});

test("what goes back is taken out of the task where it was added, not out of the lead's own words", () => {
  const own = `Write the help.\n\n${userAdds("in blue")}\n\nThat is how it has to look.`;
  const task = [own, userAdds("in blue"), "From the lead.", userAdds("and short")].join("\n\n");
  assert.equal(withoutAdded(task, ["in blue", "and short"]), `${own}\n\nFrom the lead.`);
  assert.equal(withoutAdded(own, ["not in it"]), own);
});
