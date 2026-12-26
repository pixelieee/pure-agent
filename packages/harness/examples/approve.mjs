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
    if (!title.trim() || /[\r\n]/.test(title)) throw new ToolError("the title must be one line of text"); // the model sees this and can fix it
    const file = await exec.resolve("tasks.md");
    const old = (await exec.exists(file)) ? await exec.readFile(file) : "";
    const newline = old.includes("\r\n") ? "\r\n" : "\n"; // keep the file's own line endings
    const start = old && !old.endsWith("\n") ? newline : "";
    await exec.writeFile(file, `${old}${start}- [ ] ${title.trim()}${newline}`);
    return "added";
  },
};

const name = process.env.PROVIDER ?? "anthropic"; // or openai, openai-compatible
const model = process.env.MODEL ?? DEFAULT_MODELS[name];
if (!model) throw new Error(`set MODEL: ${name} has no default model`);
const agent = new Agent({
  provider: createProvider(name, process.env),
  model,
  effort: "low",
  system: "You keep the user's task list in tasks.md.",
  tools: [read, addTask],
  canUseTool: "ask",
});

const run = agent.stream(process.argv[2] ?? "Add a task to water the plants.");
const terminal = createInterface({ input: process.stdin, output: process.stdout });
// Ctrl+C, Ctrl+D or the end of piped input: nobody can answer any more, so the answer is no and the run stops.
const closed = new Promise((resolve) => terminal.once("close", () => resolve("")));
closed.then(() => run.send({ type: "interrupt" }));
for await (const { event } of run) {
  if (event.type !== "approval_request") continue;
  const typed = terminal.question(`Allow ${event.name} ${JSON.stringify(event.input)}? [y/N] `).catch(() => "");
  const answer = await Promise.race([typed, closed]);
  run.send({ type: "approve", id: event.id, allow: answer.trim().toLowerCase() === "y" });
}
const { result, stopReason } = await run.result;
console.log(stopReason === "interrupted" ? "\nStopped." : result);
terminal.close();
