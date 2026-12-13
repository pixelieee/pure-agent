# @pure-agent/code

Pure Code: a coding agent for the terminal. Its command is `pure`. It reads and edits files in one
directory and runs shell commands there, asking before it writes or runs anything unless you allow it. It
works with Anthropic, OpenAI, Volcengine Ark and any OpenAI-compatible host.

Pure Code is built on Pure Agent Core ([`@pure-agent/core`](../core), [`@pure-agent/ai`](../ai)) and draws
its interface with [`@pure-agent/tui`](../tui).

## Install

Not on npm yet. Build it from the repository root (Node.js 20 or later):

```sh
npm ci --ignore-scripts
npm run build
node packages/code/dist/main.js --help
```

[Quickstart](docs/quickstart.md) shows how to call it as `pure` and how to set a key.

## Example

```sh
export OPENAI_API_KEY="<your key>"
cd your-project

pure                                         # interactive session (the TUI)
pure "explain what src/index.ts exports"     # one task, then exit
pure --allow write "fix the typo in README.md"
pure --json "list the TODOs" | jq -r 'select(.event.type == "done") | .event.result'
pure -c                                      # continue the last session of this directory
```

## Modes

| Command | What it does |
|---|---|
| `pure` | Full-screen input, status line, approvals, pickers; queue, steer or interrupt a running task |
| `pure --plain` | The interactive session as plain lines |
| `pure "task"` | One task; the answer on stdout (progress on stderr when piped); exit status 0, 1, 2, 3, 75, 130 or 143 |
| `pure --json "task"` | One task, one JSON event per line |
| `pure --rpc` | A long-lived JSON-lines protocol on stdin and stdout, for editors and harnesses |

## Interface

| Surface | Reference |
|---|---|
| Flags and environment variables | [Configuration](docs/configuration.md) |
| Settings files (`~/.pure/config.json`, `.pure/config.json`) | [Configuration](docs/configuration.md#settings-files) |
| Providers, models, effort | [Providers and models](docs/providers-and-models.md) |
| Keys | [Key bindings](docs/keybindings.md) |
| `/model`, `/effort`, `/resume`, ... | [Slash commands](docs/slash-commands.md) |
| Saved sessions and the log format | [Sessions](docs/sessions.md) |
| Permission modes, `--allow`, secret scrubbing | [Permissions and security](docs/permissions-and-security.md) |
| `--json` events and the `--rpc` protocol | [JSON and RPC](docs/json-and-rpc.md) |
| Windows, colours, symbols, IME | [Windows and terminals](docs/windows-and-terminals.md) |

The package exports no library API; use [`@pure-agent/core`](../core) to build your own front end.

## Documentation

- [Pure Code documentation](docs/index.md).
- [CHANGELOG.md](CHANGELOG.md).
