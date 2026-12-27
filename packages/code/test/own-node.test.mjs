// The switch with which an Electron app runs pure stays with pure (config/own-node.ts).
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { takeNodeSwitch } from "../dist/config/own-node.js";
import { api, jsonRun, tmp } from "./cli-harness.mjs";

describe("the switch of an Electron app", () => {
  test("is taken out of the environment and kept for pure's own copies", () => {
    const env = { ELECTRON_RUN_AS_NODE: "1", LANG: "C" };
    assert.deepEqual(takeNodeSwitch(env), { ELECTRON_RUN_AS_NODE: "1" });
    assert.deepEqual(env, { LANG: "C" });
    assert.deepEqual(takeNodeSwitch(env), {});
  });

  test("a command does not see it", async () => {
    const command = `node -e "console.log('switch', process.env.ELECTRON_RUN_AS_NODE)"`;
    api.reply = (b) => (b.messages.length === 1 ? { tool: { id: "t1", name: "shell", input: { command } } } : { text: "ok" });
    const { output } = await jsonRun(["-C", tmp(), "--allow", "all", "go"], { ELECTRON_RUN_AS_NODE: "1" });
    const result = output.map((l) => l.event ?? l).find((e) => e.type === "tool_result");
    assert.match(result.output, /^switch undefined$/m);
  });
});
