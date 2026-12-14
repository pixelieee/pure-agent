# Pure Agent

Pure Agent is a small TypeScript toolkit for coding agents, and a coding agent built on it. The agent is one
loop: ask the model, run the tools it calls, record everything in an append-only log, repeat. It talks to
Anthropic, OpenAI, Volcengine Ark and any OpenAI-compatible host, asks before it edits a file or runs a
command, and runs the same way in a terminal, a script or an editor.

Website: [pure-agent.dev](https://pure-agent.dev/)

## Install

Pure Agent is not on npm yet. Build it from source (Node.js 20 or later):

```sh
git clone https://github.com/pixelieee/pure-agent.git
cd pure-agent
npm ci --ignore-scripts
npm run build
```

## Use it in 30 seconds

```sh
export OPENAI_API_KEY="<your key>"            # or ARK_API_KEY, or ANTHROPIC_API_KEY
cd your-project
node /path/to/pure-agent/packages/code/dist/main.js
```

Type what you want done and press Enter. pure asks before each edit and command; `?` lists the keys and
`/` the commands. One task from the shell:

```sh
node packages/code/dist/main.js "explain what src/index.ts exports"
```

The [quickstart](packages/code/docs/quickstart.md) has the details, including how to call it as `pure`.

## Two products

| Product | What it is | Packages |
|---|---|---|
| **Pure Code** | A coding agent for the terminal, the `pure` command: a full-screen TUI, one-task mode, JSON output and a stdio RPC protocol | `@pure-agent/code` |
| **Pure Agent Core** | An SDK for building agents: models, the agent loop, tools, permission gates, an executor for where tools act | `@pure-agent/ai`, `@pure-agent/core` |

## Packages

| Package | Description |
|---|---|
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
