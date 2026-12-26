# pure-harness

Build your own agent. One import gives you a loop that asks a model for a turn, runs the tools it calls and repeats
until it is done, with approvals, hooks, sub-agents, project instructions and a log you can resume from. It works with
Anthropic, OpenAI and any endpoint that speaks one of their APIs. The code underneath is the same that
[`pure`](../code), the coding agent, runs on.

## Install

Not on npm yet: until this line is gone, a package of that name there is not a release of this one. Build the repository (see the [root README](../../README.md#install)), then import `pure-harness` from
inside the workspace. Node.js 20 or later.

## Example

An agent that answers questions about the files in a directory and can't change them:

```js
import { Agent, createProvider, readOnlyTools } from "pure-harness";

const agent = new Agent({
  provider: createProvider("openai", process.env), // needs OPENAI_API_KEY
  model: "gpt-6.3-astra",
  tools: readOnlyTools, // read, ls, glob, grep
});

const { result } = await agent.run("How many times is a request tried?");
console.log(result);
```

## More examples

Each is one short file that runs as it is. Run them in the directory the agent should work in.

| File | Shows |
|---|---|
| [`ask.mjs`](examples/ask.mjs) | Following a run as it happens: the tools it calls, the answer, the tokens |
| [`approve.mjs`](examples/approve.mjs) | A tool of your own, and a person who approves each change |
| [`delegate.mjs`](examples/delegate.mjs) | Two agents on two models: a cheap one looks things up for a better one |

| Variable | Meaning |
|---|---|
| `PROVIDER` | `anthropic` (default), `openai` or `openai-compatible` |
| `MODEL` | Model id. Required with `openai-compatible` |
| `SCOUT_MODEL` | `delegate.mjs` only: the model that looks things up. Default: `MODEL` |

Keys come from the usual variables: `ANTHROPIC_API_KEY`, or `OPENAI_API_KEY` with `OPENAI_BASE_URL` for a compatible
endpoint. For example, on a small project with `deepseek-v4-flash`:

```
$ node ask.mjs "How many times is a request tried?"
> ls {"path":"."}
> ls {"path":"src"}
> read {"path":"README.md"}
> read {"path":"src/main.js"}
> read {"path":"src/get.js"}
A request is tried **up to 3 times** by default.
...
(4403 tokens in, 406 out)
```

### Continue later

`agent.log` holds the whole conversation. Save it, and a new agent goes on from there. The log does not hold the
settings, so give the new agent the same tools and approvals:

```js
fs.writeFileSync("chat.jsonl", toJSONL(agent.log));
// later
const log = fromJSONL(fs.readFileSync("chat.jsonl", "utf8"));
const again = new Agent({ provider, model, tools: readOnlyTools, log });
```

## Before you let it write

- **An agent without `tools` gets `read`, `write`, `edit` and `shell`,** and every call runs. Pass `readOnlyTools` or
  your own list to give it less.
- **To approve calls, set `canUseTool`:** `"ask"`, or a function that decides. It is asked for every tool that writes
  or runs something.
- **What a model says is untrusted text.** It can hold hidden characters that redraw a terminal and make an approval
  show something other than what will run. The examples make them visible (`visible()`); do the same in your own.
- **`LocalExecutor` is not a sandbox.** It keeps the file tools inside the working directory, but a shell command can
  reach anything you can. For isolation, implement `Executor` over a container.

## API

This package exports the supported interface and nothing else, and a test holds it to this list:

| Area | Exports |
|---|---|
| Agent | `Agent` |
| Models | `createProvider`, `DEFAULT_MODELS`, `AnthropicProvider`, `ResponsesProvider`, `ChatProvider`, `ProviderError`, `ContextOverflowError` |
| Tools | `read`, `write`, `edit`, `shell`, `ls`, `glob`, `grep`; the sets `coreTools`, `readOnlyTools`, `allTools`; `ToolError`, `outputText` |
| Control | `commandHook` |
| Where tools act | `LocalExecutor` |
| Project instructions | `agentsMd` |
| Saving | `toJSONL`, `fromJSONL` |

The types you need to write against them (`AgentOptions`, `Tool`, `Provider`, `Executor`, `Hook`, `RunResult` and so
on) are exported too. A provider of your own throws `ContextOverflowError` when a request is too long, and the agent
then compacts the conversation and tries again. The options, events and hooks are described in the [`@pure-agent/core` README](../core#api).

Two things are reachable but not part of the promise: `body()` on the provider classes, and the `Anthropic` client type,
which follows `@anthropic-ai/sdk`.

Before 1.0 a minor version may change this interface; the [changelog](CHANGELOG.md) says what to do. The packages
underneath, `@pure-agent/core` and `@pure-agent/ai`, export more, and those extras may change in any release.
