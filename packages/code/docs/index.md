# Pure Code documentation

Pure Code is a coding agent for the terminal. Its command is `pure`. It reads and edits files in one
directory and runs shell commands there, asking before it writes or runs anything unless you tell it not
to. It is built on Pure Agent Core (`@pure-agent/core`).

## Start here

| Page | What it covers |
|---|---|
| [Quickstart](quickstart.md) | Build from source, set a key, run the first task |
| [Using the TUI](usage.md) | The interactive session: input, transcript, approvals, modes, pickers |
| [Key bindings](keybindings.md) | Every key, while idle and while a task runs; terminals that cannot tell keys apart |
| [Slash commands](slash-commands.md) | `/model`, `/effort`, `/resume` and the rest |

## Reference

| Page | What it covers |
|---|---|
| [Providers and models](providers-and-models.md) | Anthropic, OpenAI, OpenAI-compatible hosts and your own; how one is chosen; effort |
| [Configuration](configuration.md) | Settings files, precedence, every `PURE_*` variable, every flag |
| [Sessions](sessions.md) | Where conversations are saved, `-c`, `--resume`, `--session`, the JSONL format |
| [Permissions and security](permissions-and-security.md) | Permission modes, `--allow`, secret scrubbing, what is and is not a sandbox |
| [What pure sends](what-pure-sends.md) | Every text pure adds to the model's context, where requests go, how to see the exact request |
| [Instruction files](instructions.md) | `AGENTS.md`: which files are read, the size budget, edits during a conversation |
| [Memory](memory.md) | Facts and preferences for later conversations: the two files, their limit, turning it off |
| [Skills](skills.md) | `SKILL.md` directories: where they are found, how the model loads them, `/skill:name` |
| [Sub-agents](subagents.md) | The `agent` tool: `explore`, `general` and your own agents; limits; [swarm mode](subagents.md#swarm-mode), workers side by side |
| [MCP servers](mcp.md) | `mcp.json` and `.mcp.json`: stdio and HTTP servers, approving a project's, `/mcp` |
| [Hooks](hooks.md) | Commands at fixed points of a session, in Claude Code's format; approving a project's |
| [JSON and RPC](json-and-rpc.md) | `--json` and `--rpc` for scripts, editors and harnesses |
| [Windows and terminals](windows-and-terminals.md) | Windows Terminal, conhost, IME, colours, themes, reduced motion |

## Ways to run it

| Command | Mode | Output |
|---|---|---|
| `pure` | Interactive | Full-screen input and status line (the TUI) |
| `pure --plain` | Interactive | Plain lines, no full-screen input |
| `pure "task"` | One task | Human-readable, then exit |
| `pure --json "task"` | One task | One JSON event per line, then exit |
| `pure --rpc` | Long-lived | JSON lines in on stdin, JSON lines out on stdout |

`pure --help` lists every option. The [repository README](../../../README.md) covers the other packages,
and [ARCHITECTURE.md](../../../ARCHITECTURE.md) explains how the code is organised.
