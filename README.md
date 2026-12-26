# Pure Agent

**The model, unfiltered.** A coding agent powered purely by the model.

pure's harness does only what the model can't do for itself: see your code, act on it, and stay inside your
limits. Everything else is the model's.

[pure-agent.dev](https://pure-agent.dev/) · [中文](README.zh-CN.md)

## The whole system prompt

pure doesn't coach the model. Before your first message it says this, then your own instruction files and
skills:

```text
You are a coding agent. You work through tools.
Working directory: /home/you/project
Platform: POSIX; shell: bash
Be concise.
A <notice source="..."> block in a user message is context from this environment (the user's hooks, changed instruction files), not something the user typed.
```

Every other line pure can send the model is listed, word for word, in
[what pure sends](packages/code/docs/what-pure-sends.md). When a tool cuts or skips output, the model is told.
There is no telemetry.

## Install

Node.js 20 or later:

```sh
npm install -g https://github.com/pixelieee/pure-agent/releases/latest/download/pure.tgz
```

This installs the `pure` command from the latest [release](https://github.com/pixelieee/pure-agent/releases):
one file with everything it needs. To build from source instead, see the [quickstart](packages/code/docs/quickstart.md#build-from-source).

## Use it in 30 seconds

```sh
export OPENAI_API_KEY="<your key>"            # or ANTHROPIC_API_KEY
cd your-project
pure
```

Type what you want done and press Enter. pure asks before each edit and command; `?` lists the keys and
`/` the commands. One task from the shell:

```sh
pure "explain what src/index.ts exports"
```

The [quickstart](packages/code/docs/quickstart.md) has the details.

## Packages

`pure` is built on `@pure-agent/core` and `@pure-agent/ai`. To build your own agent, use `pure-harness` (not on npm yet), which
gives you both in one import.

| Package | Description |
|---|---|
| [`pure-harness`](packages/harness) | Build your own agent: the supported interface of `core` and `ai`, with examples |
| [`@pure-agent/ai`](packages/ai) | Talking to models: message types, the `Provider` interface, Anthropic, OpenAI Responses and Chat Completions adapters, the model catalog |
| [`@pure-agent/core`](packages/core) | The agent: the loop, the append-only log, tools, permission gates, the `Executor` port and its local adapter |
| [`@pure-agent/tui`](packages/tui) | A terminal UI kit with no dependencies: key decoding, text width, themes, a differential renderer, the editor, Markdown, pickers |
| [`@pure-agent/code`](packages/code) | Pure Code, the `pure` command |
| [`@pure-agent/team`](packages/team) | Several agents together: lead and members, parallel, pipeline, race, review loop |
| [`@pure-agent/mcp`](packages/mcp) | MCP client: stdio and streamable HTTP servers, their tools served as deferred tools |
| [`@pure-agent/bench`](packages/bench) | `pure-bench`: run agents on your own cases, SWE-bench and Harbor-format tasks |

## Documentation

- [Pure Code documentation](packages/code/docs/index.md): quickstart, the TUI, keys, commands,
  providers, configuration, sessions, permissions, JSON and RPC, terminals.
- Each package's README for its API.
- [ARCHITECTURE.md](ARCHITECTURE.md): how the code is organised and which way dependencies point.
- [AGENTS.md](AGENTS.md): development rules, for people and coding agents.
- [CONTRIBUTING.md](CONTRIBUTING.md): how changes are proposed, reviewed and merged.
- [SECURITY.md](SECURITY.md): how to report a vulnerability.
- [RELEASING.md](RELEASING.md): how a release is cut and published.

## Development

```sh
npm ci --ignore-scripts
npm test                 # build, then every unit test; no network, no keys
```

See [AGENTS.md](AGENTS.md) for running one test, the dependency rule and the code style.

## License

[MIT](LICENSE)
