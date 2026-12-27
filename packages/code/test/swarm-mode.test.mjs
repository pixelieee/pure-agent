// Turning a session's swarm on and off (session/swarm-mode.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import { SWARM_NOTICE, SWARM_OFF } from "../dist/session/swarm.js";
import { SwarmMode } from "../dist/session/swarm-mode.js";

/** A mode whose swarm only counts how often it was closed, with the folders it was given and what the user was told. */
function setup() {
  const [dirs, told] = [[], []];
  const swarm = { closed: 0, close: async () => void swarm.closed++, earlier: () => undefined };
  const mode = new SwarmMode(
    (dir) => (dirs.push(dir), { swarm, tools: [] }),
    (text) => told.push(text),
  );
  return { mode, swarm, dirs, told };
}
const notice = (content) => ({ type: "notice", source: "swarm", content });

describe("SwarmMode", () => {
  test("a temporary folder that can't be removed is reported, and the mode is off all the same (#266)", async (t) => {
    const { mode, swarm, dirs, told } = setup();
    mode.start([]);
    assert.ok(!fs.existsSync(dirs[0]));
    const rm = t.mock.method(fs, "rmSync", () => {
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    });
    await mode.close();
    assert.equal(mode.off(), true);
    assert.deepEqual(told, [`the workers' conversations could not be removed (EBUSY): ${dirs[0]}`]);
    await mode.close();
    assert.equal(rm.mock.callCount(), 1, "it is not tried again");
    assert.deepEqual([mode.swarm, swarm.closed], [undefined, 1]);
  });

  test("the model hears of each change once, whether or not the notice before has reached the log (#266)", async () => {
    const { mode } = setup();
    mode.start([], { dir: "dir", own: true });
    assert.equal(mode.notice([]), SWARM_NOTICE);
    assert.equal(mode.notice([]), undefined);
    mode.off();
    assert.equal(mode.notice([]), SWARM_OFF);
    assert.equal(mode.notice([notice(SWARM_NOTICE)]), undefined);
    // Another conversation goes by its own log.
    mode.leave();
    assert.equal(mode.notice([notice(SWARM_NOTICE)]), SWARM_OFF);
    mode.leave();
    assert.equal(mode.notice([notice(SWARM_NOTICE), notice(SWARM_OFF)]), undefined);
  });
});
