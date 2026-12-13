import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { Agent, formatSkills, skillBudgetChars } from "@pure-agent/core";
import { fakeClient, text, toolUse } from "../../../test/helpers.mjs";

function skillDir(name, body, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pure-skill-${name}-`));
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\r\nname: ${name}\r\ndescription: about ${name}\r\n---\r\n${body}\r\n`);
  for (const [f, c] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  }
  return dir;
}

describe("formatSkills()", () => {
  test("every name listed; descriptions whole or absent within the budget; user-only skills not listed", () => {
    const skills = [
      { name: "a", description: "x".repeat(30), dir: "/a" },
      { name: "b", description: "y".repeat(300), dir: "/b" },
      { name: "c", description: "z".repeat(10), dir: "/c" },
      { name: "hidden", description: "secret", dir: "/h", modelInvocable: false },
    ];
    const { text, nameOnly } = formatSkills(skills, 100);
    assert.equal(nameOnly, 1);
    assert.match(text, /^- a: x{30}$/m);
    assert.match(text, /^- b$/m);
    assert.match(text, /^- c: z{10}$/m);
    assert.match(text, /listed by name only/);
    assert.doesNotMatch(text, /hidden/);
    assert.deepEqual(formatSkills([skills[3]], 100), { text: "", nameOnly: 0 });
  });

  test("the budget is 2% of the window, 2,000 to 5,000 tokens, 8,000 characters when unknown", () => {
    assert.equal(skillBudgetChars(), 8000);
    assert.equal(skillBudgetChars(200_000), 16_000);
    assert.equal(skillBudgetChars(32_000), 8000);
    assert.equal(skillBudgetChars(1_000_000), 20_000);
  });
});

describe("skills in an agent", () => {
  test("listed at the end of the system prompt; the skill tool returns the body, its directory and files", async () => {
    const dir = skillDir("deploy", "Run the deploy script.", { "scripts/go.sh": "echo", "notes.md": "n" });
    let turn = 0;
    const client = fakeClient(() =>
      ++turn === 1
        ? { stop_reason: "tool_use", content: [toolUse("s1", "skill", { name: "deploy", args: "to staging" })] }
        : { content: [text("done")] },
    );
    const agent = new Agent({ client, tools: [], system: "base", skills: [{ name: "deploy", description: "Deploying the app", dir }] });
    assert.deepEqual(
      agent.tools.map((t) => t.name),
      ["skill"],
    );
    await agent.run("deploy it");
    assert.match(client.requests[0].system, /^base\n\n# Skills\n[\s\S]*- deploy: Deploying the app\n<\/available_skills>$/);
    const result = agent.log.find((e) => e.type === "tool_result");
    assert.equal(result.isError, false);
    assert.equal(
      result.output,
      `<skill name="deploy">\nRun the deploy script.\n</skill>\n\nBase directory: ${dir} (paths in the skill are relative to it)\nFiles: notes.md, scripts/go.sh\n\nArguments: to staging`,
    );
  });

  test("no tool without a skill the model can load; unknown and user-only names are errors with suggestions", async () => {
    const plain = new Agent({
      client: fakeClient(() => ({ content: [text("ok")] })),
      tools: [],
      skills: [{ name: "x", description: "d", dir: "/x", modelInvocable: false }],
    });
    assert.equal(plain.tools.length, 0);
    const calls = [toolUse("1", "skill", { name: "deplo" }), toolUse("2", "skill", { name: "secret" })];
    let turn = 0;
    const agent = new Agent({
      client: fakeClient(() => (++turn === 1 ? { stop_reason: "tool_use", content: calls } : { content: [text("ok")] })),
      tools: [],
      skills: [
        { name: "deploy", description: "d", dir: "/d" },
        { name: "secret", description: "s", dir: "/s", modelInvocable: false },
      ],
    });
    await agent.run("go");
    const out = agent.log.filter((e) => e.type === "tool_result").map((e) => [e.isError, e.output]);
    assert.deepEqual(out, [
      [true, "No skill named deplo. Did you mean deploy?"],
      [true, "The skill secret can only be invoked by the user."],
    ]);
  });

  test("setSkills: the listing stays, the change is a notice, the new set loads; fork inherits it", async () => {
    const a = skillDir("alpha", "Alpha body.");
    const b = skillDir("beta", "Beta body.");
    let turn = 0;
    const client = fakeClient(() =>
      ++turn === 2 ? { stop_reason: "tool_use", content: [toolUse("s", "skill", { name: "beta" })] } : { content: [text("ok")] },
    );
    const agent = new Agent({ client, tools: [], system: "base", skills: [{ name: "alpha", description: "A", dir: a }] });
    await agent.run("one");
    agent.setSkills([{ name: "beta", description: "B", dir: b }]);
    await agent.run("two");
    assert.equal(client.requests[1].system, client.requests[0].system);
    const sent = client.requests[1].messages.at(-1).content;
    assert.match(sent[1].text, /source="skills"[\s\S]*- added beta: B\n- removed alpha: it can no longer be loaded/);
    assert.match(agent.log.find((e) => e.type === "tool_result").output, /Beta body\./);
    assert.deepEqual(
      agent.fork().skills.map((s) => s.name),
      ["beta"],
    );
    agent.setSkills([{ name: "beta", description: "B", dir: b }]);
    assert.equal(agent.log.filter((e) => e.type === "notice").length, 1, "no change, no notice");
  });
});
