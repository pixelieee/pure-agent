// A tool of your own, and a person who approves each change. The agent keeps a task list in tasks.md.
//   node approve.mjs "Add a task to water the plants."
import { createInterface } from "node:readline/promises";
import { Agent, createProvider, DEFAULT_MODELS, read, ToolError } from "pure-harness";

const addTask = {
  name: "add_task",
  description: "Add one task to the end of tasks.md.",
  permission: "write", // so every call asks first
  inputSchema: { type: "object", properties: { title: { type: "string", description: "The task, in one line" } }, required: ["title"] },
  async run({ title }, { exec }) {
    if (!title.trim() || title.includes("\n")) throw new ToolError("the title must be one line of text"); // the model sees this and can fix it
    const file = await exec.resolve("tasks.md");
    const old = (await exec.exists(file)) ? await exec.readFile(file) : "";
    await exec.writeFile(file, `${old}- [ ] ${title.trim()}\n`);
    return "added";
  },
};

const name = process.env.PROVIDER ?? "anthropic"; // or openai, openai-compatible
const agent = new Agent({
  provider: createProvider(name, process.env),
  model: process.env.MODEL ?? DEFAULT_MODELS[name],
  effort: "low",
  system: "You keep the user's task list in tasks.md.",
  tools: [read, addTask],
  canUseTool: "ask",
});

const terminal = createInterface({ input: process.stdin, output: process.stdout });
const run = agent.stream(process.argv[2] ?? "Add a task to water the plants.");
for await (const { event } of run) {
  if (event.type !== "approval_request") continue;
  const answer = await terminal.question(`Allow ${event.name} ${JSON.stringify(event.input)}? [y/N] `);
  run.send({ type: "approve", id: event.id, allow: answer.trim().toLowerCase() === "y" });
}
terminal.close();
console.log((await run.result).result);
