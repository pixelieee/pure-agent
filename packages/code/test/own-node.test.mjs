// The switch with which an Electron app runs pure stays with pure (config/own-node.ts).
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { takeNodeSwitch } from "../dist/config/own-node.js";
import { api, client, jsonRun, tmp } from "./cli-harness.mjs";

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

  test("a swarm's worker, which is pure too, is started with it", async () => {
    // It takes the switch out of its own environment as well, so what it was started with is written down before that.
    const seen = path.join(tmp(), "seen.txt");
    const before = path.join(tmp(), "before.mjs");
    const write = `fs.writeFileSync(${JSON.stringify(seen)}, String(process.env.ELECTRON_RUN_AS_NODE))`;
    fs.writeFileSync(before, `import fs from "node:fs";\nif (process.argv.includes("--worker")) ${write};\n`);
    api.reply = (b) => {
      const asks = b.tools.some((t) => t.name === "stop") && !JSON.stringify(b.messages).includes("Started w");
      return asks ? { tool: { id: "l1", name: "agent", input: { name: "w", task: "look" } } } : { text: "ok" };
    };
    const c = await client(["-C", tmp()], { ELECTRON_RUN_AS_NODE: "1", NODE_OPTIONS: `--import=${pathToFileURL(before)}` });
    await c.ask({ type: "set", swarm: true });
    c.send({ type: "prompt", content: "go" });
    await c.event("subagent_start");
    await c.until((l) => l.agent === "agent" && l.event?.type === "done");
    await c.close();
    assert.equal(fs.readFileSync(seen, "utf8"), "1");
  });
});
