// Ask a question about the files in this directory. The agent can read and search, and change nothing.
//   node ask.mjs "Where is the retry policy defined?"
import { Agent, createProvider, DEFAULT_MODELS, readOnlyTools } from "pure-harness";

/** Text from the model with its hidden characters shown, so it can't redraw the screen or hide part of itself. */
const visible = (text) => text.replace(/(?![\n\t])[\p{Cc}\p{Cf}\u2028\u2029]/gu, (c) => `\\u{${c.codePointAt(0).toString(16)}}`);

const name = process.env.PROVIDER ?? "anthropic"; // or openai, openai-compatible
const model = process.env.MODEL ?? DEFAULT_MODELS[name];
if (!model) throw new Error(`set MODEL: ${name} has no default model`);
const agent = new Agent({
  provider: createProvider(name, process.env),
  model,
  effort: "low",
  tools: readOnlyTools,
});

const run = agent.stream(process.argv[2] ?? "What is in this directory? Answer in one sentence.");
for await (const { event } of run) {
  if (event.type === "tool_call") console.log(visible(`> ${event.name} ${JSON.stringify(event.input)}`));
}
const { result, usage } = await run.result;
console.log(visible(result));
console.log(`(${usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens} tokens in, ${usage.outputTokens} out)`);
