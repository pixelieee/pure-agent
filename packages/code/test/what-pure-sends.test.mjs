// docs/what-pure-sends.md quotes the prompts pure sends; this keeps each quote equal to the text in the code.
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, test } from "node:test";
import { BackgroundCommands, defaultSystemPrompt, renderInstructions } from "@pure-agent/core";
import { BUILTIN_AGENTS } from "../dist/session/agents.js";
import { BTW_PROMPT, repliedNote, REPLY_PROMPT } from "../dist/session/side-questions.js";
import { NAME_PROMPT } from "../dist/session/naming.js";
import { HEADLESS_NOTICE } from "../dist/session/ask-user.js";
import { REVIEW_PROMPT } from "../dist/session/review.js";
import { SWARM_NOTICE, SWARM_OFF } from "../dist/session/swarm-words.js";

const doc = fs.readFileSync(new URL("../docs/what-pure-sends.md", import.meta.url), "utf8");
const quoted = (text, what) => assert.ok(doc.includes(text), `the page quotes ${what} as it is in the code`);

describe("what-pure-sends.md", () => {
  test("the base system prompt, with its per-session values as placeholders", () => {
    const base = defaultSystemPrompt({ cwd: "<cwd>", platform: "linux", shell: "<shell>" }).replace("POSIX", "<platform>");
    quoted(`\`\`\`text\n${base}\n\`\`\``, "the base system prompt");
  });
  test("the memory section", () => {
    const file = { path: "<file>", scope: "<user or project>", kind: "memory", text: "<the file's text>", bytes: 1, hash: "" };
    quoted(`\`\`\`text\n${renderInstructions({ files: [file], skipped: [] })}\n\`\`\``, "the memory section");
  });
  test("the headless notice and the sub-agent, /review, /btw and reply prompts", () => {
    quoted(HEADLESS_NOTICE, "the headless notice");
    for (const a of BUILTIN_AGENTS) quoted(a.prompt, `the ${a.name} agent's prompt`);
    quoted(REVIEW_PROMPT, "the /review prompt");
    quoted(BTW_PROMPT, "the /btw prompt");
    quoted(REPLY_PROMPT, "the prompt for an answer while a task runs");
    quoted(repliedNote("<the answer>"), "the notice that a message was answered");
    quoted(NAME_PROMPT, "the prompt for a name");
    quoted(SWARM_NOTICE, "the swarm mode notice");
    quoted(SWARM_OFF, "the notice that swarm mode is off");
  });
  test("the notice of background commands in a conversation that is opened again", () => {
    const call = { type: "tool_use", id: "a", name: "shell", input: { command: "serve" } };
    const log = [
      { type: "model_response", message: { content: [call] } },
      { type: "tool_result", id: "a", name: "shell", output: "Running in the background as sh-ab12. It is a service", isError: false },
    ];
    const [head, line] = new BackgroundCommands().cutOff(log).content.split("\n");
    assert.equal(line, "- sh-ab12: serve");
    quoted(head, "the notice");
  });
});
