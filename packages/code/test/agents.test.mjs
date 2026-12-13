import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { Agent, coreTools } from "@pure-agent/core";
import { agentTool, BUILTIN_AGENTS, loadAgents } from "../dist/session/agents.js";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "pure-agents-")));

describe("agent files", () => {
  test("name, description, tools and a prompt; anything else, a taken name or an unknown tool is skipped loudly", () => {
    const cwd = tmp();
    fs.mkdirSync(path.join(cwd, ".git"));
    const dir = path.join(cwd, ".agents", "agents");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "reviewer.md"), "---\ndescription: Reviews changes\ntools: read, grep\n---\nFind bugs.\n");
    fs.writeFileSync(path.join(dir, "fast.md"), "---\ndescription: d\nmodel: haiku\n---\n");
    fs.writeFileSync(path.join(dir, "explore.md"), "---\ndescription: mine\n---\n");
    fs.writeFileSync(path.join(dir, "odd.md"), "---\ndescription: d\ntools: read, teleport\n---\n");
    const r = loadAgents({ cwd, home: tmp(), userHome: tmp() });
    assert.deepEqual(r.agents, [
      {
        name: "reviewer",
        description: "Reviews changes",
        tools: ["read", "grep"],
        prompt: "Find bugs.",
        source: "project",
        file: path.join(dir, "reviewer.md"),
      },
    ]);
    const d = r.diagnostics.join("\n");
    assert.match(d, /"explore" is already built in/);
    assert.match(d, /"model" not supported, skipped/);
    assert.match(d, /unknown tool teleport, skipped/);
  });
});

describe("the agent tool", () => {
  test("explore gets only its read tools, never the agent tool, and its own system prompt", async () => {
    let child;
    const client = fakeClient((n, params) => {
      if (n === 1) return { stop_reason: "tool_use", content: [toolUse("a", "agent", { agent: "explore", task: "where is x?" })] };
      if (params.system.includes("exploring code")) {
        child = params;
        return { content: [text("in x.ts")] };
      }
      return { content: [text("done")] };
    });
    let session;
    const tool = agentTool(
      BUILTIN_AGENTS,
      () => session,
      () => "base",
    );
    session = new Agent({ client, tools: [...coreTools, tool], system: "base" });
    const r = await session.run("find x");
    assert.equal(r.stopReason, "end_turn");
    assert.deepEqual(
      child.tools.map((t) => t.name),
      ["read", "ls", "glob", "grep"],
    );
    assert.match(child.system, /^base\n\nYou are a sub-agent exploring code/);
    assert.equal(session.log.find((e) => e.type === "tool_result").output, "in x.ts");
    assert.equal(r.children[0].path, "agent/explore#1");
  });
});
