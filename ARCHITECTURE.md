# Architecture

Pure Agent is a monorepo with two products:

- **Pure Agent Core**: a TypeScript SDK for building agents. It is made of `@pure-agent/ai`, which talks to models, and `@pure-agent/core`, which runs the agent loop.
- **Pure Code**: a coding agent for the terminal, `@pure-agent/code`, whose command is `pure`. It is built on Pure Agent Core.

This file is the map: what lives where, which way dependencies point, and the few abstractions everything else hangs on. Read it before you move code between packages.

## Packages

```
packages/
├─ ai/      @pure-agent/ai     models: message types, the Provider interface, Anthropic / OpenAI Responses /
│                               Chat Completions adapters, HTTP and streaming, the model catalog
├─ core/    @pure-agent/core   the agent: loop, append-only log, tools, permission gates, the Executor port
│                               and its local adapter
├─ tui/     @pure-agent/tui    terminal UI kit: keys, width, theme, screen, editor, markdown, transcript, pickers
├─ code/    @pure-agent/code   Pure Code, the `pure` command: settings, sessions, slash commands, the four modes
├─ team/    @pure-agent/team   several agents working together, on top of core
└─ bench/   @pure-agent/bench  benchmark runner (local cases, SWE-bench, Harbor), on top of core
```

Each package has `src/`, `test/`, `README.md` and `CHANGELOG.md`. Pure Code also has `docs/` (user documentation) and `examples/`. The root `test/` holds only tests that span packages. `docs/` at the root is the pure-agent.dev website, not documentation source.

## Dependency rule

| Package | May import |
|---|---|
| `ai` | nothing of ours |
| `tui` | nothing of ours |
| `core` | `ai` |
| `team`, `bench` | `core`, `ai` |
| `code` | `core`, `ai`, `tui` |

- Nothing imports upward, and nothing skips a package's public entry point (`@pure-agent/x`, never `@pure-agent/x/src/...` or a relative path into another package).
- `ai` knows nothing about agents, tools or files.
- `core` knows nothing about terminals, settings files or which provider a user picked.
- `tui` knows nothing about agents or models. It renders data handed to it.
- Only `code` reads `process.argv`, the user's settings files, or the terminal.
- `scripts/check-deps.mjs` enforces this rule in CI.

## Core abstractions

| Abstraction | Where | Pattern | Why |
|---|---|---|---|
| `Message`, `ContentBlock`, `Usage`, `Effort` | ai `types.ts` | Shared kernel | One vocabulary for every layer. The JSON shape matches the Anthropic Messages format, so session logs stay portable, but no vendor SDK type leaks into the API. |
| `Provider` | ai `provider.ts` | Strategy + Adapter | One interface (`sample`, `listModels`) that each API adapts to. The loop never knows which API it talks to. |
| Model catalog | ai `models/` | Registry, data not code | Aliases, defaults, context windows and effort levels per model family live in one table, not spread across adapters and the CLI. |
| `createProvider(name, env)` | ai `registry.ts` | Factory | The one place that turns a provider name and environment variables into a `Provider`. |
| `Agent` / `Run` | core `agent.ts` | Event stream | A run is an `AsyncIterable` of envelopes: thinking, text, tool calls, approvals, results. Front ends only consume events. |
| Log | core `log.ts` | Event sourcing | The conversation is an append-only list of events. `fold` rebuilds messages from it. Resume, fork and replay are all folds. |
| `Executor` | core `types.ts`, `executors/local.ts` | Port and adapter | Tools touch files and processes only through this interface, so the same agent runs on the local machine or in a Docker container (bench). |
| `Tool` | core `tools/` | Command object | A name, a JSON schema, a permission level and `run(input, ctx)`. Tools are data, so a front end can list, filter or wrap them. |
| Permission gates | core `agent.ts` | Chain of responsibility | Every `canUseTool` gate from the agent and the agents above it (a sub-agent run as a tool) is asked in turn, outermost first; one deny stops the call. |
| `AgentSession` | code `session/` | Facade | Owns the agent, provider, model, effort, permission mode and session file. Every mode drives it the same way, so switching models or resuming works identically in the TUI, print, JSON and RPC modes. |
| Slash commands | code `commands/` | Command + Registry | Each command is an object `{ name, summary, whileBusy, run(ctx, arg) }` in one registry, shared by every mode. Adding a command is adding a file. |
| Key bindings | code `modes/interactive/keymap.ts` | Table, data not code | Keys map to intents (`send`, `steer`, `interrupt`, `newline`...), so hints, the `?` sheet and the handler all come from one table. |
| `Transcript`, `Screen` | tui | Retained model + immediate render | The transcript keeps state; each frame renders it. Finished blocks go to scrollback once and are never redrawn. |

## Inside Pure Code

```
packages/code/src/
├─ main.ts            composition root: parse args, build settings and session, pick a mode
├─ cli/               argument parsing and validation, --help text
├─ config/            settings files and their precedence (flags > env > project > user), credentials, paths
├─ session/           AgentSession, SessionStore (JSONL logs + sidecar metadata), resume and replay
├─ commands/          one file per slash command, plus the registry
└─ modes/
   ├─ interactive/    the TUI app: app.ts (state and run lifecycle), keymap.ts, view.ts (frame layout),
   │                  setup.ts (first-run), banner.ts
   ├─ print.ts        `pure "task"`: human-readable output, no TUI
   ├─ json.ts         `pure --json`: one event per line
   └─ rpc.ts          `pure --rpc`: JSON lines in, JSON lines out
```

`main.ts` is the only module with side effects at import time. Everything else exports functions and classes, so it can be tested without spawning a process.

## A turn, end to end

1. The front end (a mode) calls `session.send(text)`.
2. `AgentSession` appends the user event and starts `agent.stream()`.
3. The loop asks the `Provider` for a sample. The adapter turns the request into its API's format, streams the response, and emits `thinking` and `text` events as they arrive.
4. For each tool call, the loop validates the input against the tool's schema, runs the permission gates (which may emit `approval_request` and wait), then runs the tool through the `Executor`.
5. Results go back to the model. The loop repeats until the model stops, a limit is hit, or the user interrupts.
6. Every log event is appended to the session file as it happens. The front end renders the live events.

## Conventions

- **ESM, strict TypeScript, Node ≥ 20.** No runtime dependencies beyond `@anthropic-ai/sdk` (only in ai's Anthropic adapter) and `smol-toml` (only in bench).
- **Errors.** Expected failures are typed (`ProviderError`, `ToolError`) and carry a message fit to show the user. Anything else is a bug and surfaces with its stack.
- **Tests.** `node:test`, hermetic: fake providers, temporary directories, `@xterm/headless` for screens. No test calls a real model.
- **Lint and format.** Biome, checked in CI.
- **Commits.** Conventional Commits, small PRs (see `CONTRIBUTING.md`).
