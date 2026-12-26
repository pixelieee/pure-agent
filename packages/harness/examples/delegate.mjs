// Two agents on two models: a cheap one finds things, a better one thinks about what it found.
//   SCOUT_MODEL=<a cheaper model> node delegate.mjs "How are errors handled here?"
import { Agent, createProvider, DEFAULT_MODELS, readOnlyTools } from "pure-harness";

/** Text from the model with its hidden characters shown, so it can't redraw the screen or hide part of itself. */
const visible = (text) => text.replace(/(?![\n\t])[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

const name = process.env.PROVIDER ?? "anthropic"; // or openai, openai-compatible
const provider = createProvider(name, process.env);
const model = process.env.MODEL ?? DEFAULT_MODELS[name];
if (!model) throw new Error(`set MODEL: ${name} has no default model`);

const scout = new Agent({
  provider,
  model: process.env.SCOUT_MODEL ?? model,
  effort: "low",
  system: "Find what you are asked for in the files. Answer with paths, line numbers and the lines themselves.",
  tools: readOnlyTools,
});
const lead = new Agent({
  provider,
  model,
  system: "Answer questions about the project in this directory. Send the scout to look things up; ask it several things at once when you can.",
  tools: [scout.asTool({ name: "scout", description: "Finds things in the project's files. Knows only what you tell it." })],
});

const { result, children = [] } = await lead.run(process.argv[2] ?? "What does this project do, and where does it start?", {
  onEvent: ({ agent, event }) => {
    if (event.type === "tool_call") console.log(visible(`${agent} > ${event.name} ${JSON.stringify(event.input)}`));
  },
});
console.log(visible(result));
console.log(`(the scout was sent ${children.length} times)`);
