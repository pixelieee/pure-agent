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

/** Text from the model with its hidden characters shown, so it can't redraw the screen or hide part of itself. */
const visible = (text) => text.replace(/(?![\n\t])[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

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
const stop = () => run.send({ type: "interrupt" });
terminal.on("SIGINT", () => {
  terminal.close();
  stop();
});
// Ctrl+C, Ctrl+D or the end of piped input: nobody can answer any more, so a change that needs a yes stops the run.
const closed = new Promise((resolve) => terminal.once("close", resolve));
for await (const { event } of run) {
  if (event.type !== "approval_request") continue;
  const typed = terminal.question(visible(`Allow ${event.name} ${JSON.stringify(event.input)}? [y/N] `)).catch(() => undefined);
  const answer = await Promise.race([typed, closed]);
  if (answer === undefined) stop();
  else run.send({ type: "approve", id: event.id, allow: /^y(es)?$/i.test(answer.trim()) });
}
const { result, stopReason } = await run.result;
terminal.close();
if (stopReason === "interrupted") {
  console.log("\nStopped.");
  process.exitCode = 1;
} else console.log(visible(result));
