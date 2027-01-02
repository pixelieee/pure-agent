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
├─ code/    @pure-agent/code   Pure Code, the `pure` command: settings, sessions, slash commands, the permission modes
├─ team/    @pure-agent/team   several agents working together, on top of core
├─ mcp/     @pure-agent/mcp    MCP client: connects to MCP servers, serves their tools as deferred tools
└─ bench/   @pure-agent/bench  benchmark runner (local cases, SWE-bench, Harbor), on top of core
```

Each package has `src/`, `test/`, `README.md` and `CHANGELOG.md`. Pure Code also has `docs/` (user documentation), and tui has `examples/`. The root `test/` holds only tests that span packages. `docs/` at the root is the pure-agent.dev website, not documentation source.

## Dependency rule

| Package | May import |
|---|---|
| `ai` | nothing of ours |
| `tui` | nothing of ours |
| `core` | `ai` |
| `team`, `bench`, `mcp` | `core`, `ai` |
| `code` | `core`, `ai`, `tui`, `mcp` |

- Nothing imports upward, and nothing skips a package's public entry point (`@pure-agent/x`, never `@pure-agent/x/src/...` or a relative path into another package).
- `ai` knows nothing about agents, tools or files.
- `core` knows nothing about terminals, settings files or which provider a user picked.
- `tui` knows nothing about agents or models. It renders data handed to it.
- Only `code` reads `process.argv`, the user's settings files, or the terminal.
- `scripts/check-deps.mjs` enforces this rule. It reads the table above, so the table is the rule. CI runs it as part of `npm run check`.

## Core abstractions

| Abstraction | Where | Pattern | Why |
|---|---|---|---|
| `Message`, `ContentBlock`, `Usage`, `Effort` | ai `types.ts` | Shared kernel | One vocabulary for every layer. The JSON shape matches the Anthropic Messages format, so session logs stay portable, but no vendor SDK type leaks into the API. |
| `Provider` | ai `provider.ts` | Strategy + Adapter | One interface (`sample`, `listModels`) that each API adapts to. The loop never knows which API it talks to. |
| Model catalog | ai `models/` | Registry, data not code | Default models, aliases, families, context windows and effort levels live in `models/` (one file per vendor), not spread across adapters and the CLI. |
| `createProvider(name, env)` | ai `registry.ts` | Factory | The one place that turns a provider name and environment variables into a `Provider`. |
| `Agent` / `Run` | core `agent.ts`, `loop.ts` | Event stream | A run is an `AsyncIterable` of envelopes: thinking, text, tool calls, approvals, results. Front ends only consume events. |
| Log | core `log.ts` | Event sourcing | The conversation is an append-only list of events. `fold` rebuilds messages from it. Resume, fork and replay are all folds. |
| `Loop`, `SystemPrompt`, `ToolRunner`, `Compactor`, `Replay` | core `loop.ts`, `system-prompt.ts`, `tool-runner.ts`, `compactor.ts`, `replay.ts` | Collaborators of `Agent` | `agent.ts` holds the conversation and puts the parts together; the options are in `options.ts`. `Loop` runs a task turn by turn (what it does while work goes on elsewhere is in `background.ts`); `SystemPrompt` holds the prompt and tells what changed since it was sent; `ToolRunner` checks and runs the tool calls of a response, with the gates (`gates.ts`) and questions to the user (`ask.ts`); `Compactor` summarizes a conversation that no longer fits (its rules are in `compaction.ts`, sizes in `context-meter.ts`); `Replay` hands out what a recorded log holds. All are internal. What they share of one run is in `runtime.ts`. |
| Sub-agents | core `sub-agent.ts` | An agent as a tool | `Agent.asTool()` makes a tool whose calls each run a fresh fork. The file holds the limits (how deep, how many at once) and what a call hands down: the gates and hooks of the agents above. |
| `Executor` | core `types.ts`, `local.ts` | Port and adapter | Tools touch files and processes only through this interface, so the same agent runs on the local machine or in a Docker container (bench). The local one runs a command in `run-command.ts` and ends it, with what it started, in `process-tree.ts`. |
| `findProgram`, `resolveProgram` | core `programs.ts` | Shared lookup | Every program that is started by name (shells, hooks, MCP servers, git, docker) is looked up here, on PATH only. `tui` is handed the path. |
| `Tool` | core `tools/` | Command object | A name, a JSON schema, a permission level and `run(input, ctx)`. Tools are data, so a front end can list, filter or wrap them. |
| `BackgroundCommands` | core `shell/` | Facade + Observer | Commands that go on beside the agent's turns. `command.ts` is one command and its output, `background-commands.ts` holds those of a conversation and is the agent's `Background`, `tools.ts` is the model's side, and `words.ts` is every text that the model gets about them. |
| Permission gates | core `gates.ts` | Chain of responsibility | Every `canUseTool` gate from the agent and the agents above it (a sub-agent run as a tool) is asked in turn, outermost first; one deny stops the call. |
| `AgentSession` | code `session/agent-session.ts` | Facade | Owns the agent, provider, model, effort and session file (`stream`, `save`, `switchModel`, `setEffort`, `resume`, `replay`, `models`). Every mode drives it the same way, so switching models or resuming works identically in the TUI, print, JSON and RPC modes. The permission mode belongs to the front end (the TUI, or `--rpc`'s client); `modes/permission-mode.ts` says what each does, and `modes/approvals.ts` keeps it with the "always" rules and the waiting calls. |
| Slash commands | code `commands/` | Command + Registry | Each command is an object `{ name, args?, summary, whileBusy?, open?(ui, arg), run(ctx, arg) }` in one registry, shared by every mode. `run` prints through a `CommandOutput`. `open` lets the TUI take a command over with a picker. Adding a command is adding a file and a line in `commands/index.ts`. |
| Key bindings | code `modes/interactive/keymap.ts` | Table, data not code | Keys map to intents (`send`, `send-other`, `newline`, `stop`...), so hints, the `?` sheet and the handler all come from one table. Each intent has one key, except for two keys marked as fallbacks for terminals that cannot send the main one: Alt+M for Shift+Tab, and `\` then Enter for Shift+Enter. A test enforces this. |
| `Transcript`, `Screen` | tui | Retained model + immediate render | The transcript keeps state; each frame renders it. Finished blocks go to scrollback once and are never redrawn. |

## Inside Pure Code

```
packages/code/src/
├─ main.ts            composition root: parse args, build settings and session, pick a mode
├─ cli/args.ts        argument parsing and validation, --help text
├─ common/            terminal-text.ts (colours, control characters made visible), json-lines.ts, blocks.ts,
│                     replace-file.ts (a file is written whole or not at all), change-file.ts (a user's
│                     file is changed, unless somebody else changed it meanwhile), quoted.ts (a model's words in a
│                     notice), read-text.ts (without a byte order mark), json-problem.ts (where a text stops
│                     being JSON),
│                     without-address.ts (an endpoint's words without its address), log-lines.ts (some lines of a
│                     large JSON Lines file), regular-file.ts (reading no pipe, and no longer than a signal
│                     allows), or-aborted.ts (waiting for what can't be stopped), input-turn.ts (letting in
│                     what came during blocking work), steers.ts (whether the task has dealt with a message
│                     sent into it), main-repo.ts (the folder that
│                     stands for a project), project-name.ts (what its folder under ~/.pure is called),
│                     secret-text.ts (whether a text holds a key or a password)
├─ config/            settings.ts (settings files; flags > env > project > user), credentials.ts,
│                     worker-trust.ts (what a swarm's workers run without a saved approval),
│                     endpoint.ts, providers.ts (picking a provider), configure-provider.ts (setting one up),
│                     remove-provider.ts (forgetting one),
│                     hooks.ts, hook-scripts.ts (the files a hook names), hook-file.ts (changing the user's
│                     hooks), mcp.ts, mcp-file.ts (changing the
│                     user's servers), skills.ts, user-instructions.ts (the user's AGENTS.md),
│                     memory.ts (the memory files), memory-write.ts (adding a
│                     line to one), memory-suggestions.ts (what the model suggests), memory-changes.ts (taking a
│                     change back), memory-own.ts (which lines are the model's), memory-set.ts (all of it, for the commands), paths.ts,
│                     own-node.ts (the switch with which an Electron app runs pure on its Node)
├─ session/           agent-session.ts (AgentSession), store.ts (JSONL logs + sidecar metadata), saved-log.ts,
│                     step-saver.ts (when a run is saved),
│                     search.ts (words in saved conversations), usage-history.ts (what they used),
│                     conversation-files.ts (their files, for reading many),
│                     model-lists.ts (each provider's models, the current model's window), model-cache.ts,
│                     start.ts (what a start needs of the settings), no-provider.ts (while the
│                     chosen provider can't be used),
│                     setup-provider.ts (switching to a provider once it is set up), check-provider.ts (whether
│                     it answers),
│                     skill-prompt.ts (`/skill:` in a prompt),
│                     session-commands.ts (the background commands), command-output.ts (the folder of their output),
│                     agents.ts (the `agent` tool), agent-model.ts (an agent's own model), agent-set.ts (the agents
│                     now, and as the task began), agent-changes.ts (the user's files and setting), ask-user.ts, checklist.ts, speech.ts (reminds the model to talk while it works), remember-tool.ts, side-questions.ts (/btw), naming.ts,
│                     review.ts (/review), protected-paths.ts and repeat-guard.ts (built-in hooks), swarm.ts
│                     (the workers and their limits), swarm-mode.ts (turning it on and off), worker.ts (one
│                     worker process), swarm-tools.ts (the lead's tools), swarm-files.ts (the workers on disk),
│                     swarm-report.ts and swarm-earlier.ts (what the lead is told of a worker),
│                     swarm-told.ts (which reports the lead's saved log has), swarm-wake.ts (waiting for one),
│                     worker-activity.ts (what a worker does now, and when it is silent for long)
├─ commands/          one file per slash command, index.ts (the registry), parse.ts (matching,
│                     completion, parsing a line), types.ts, shared.ts, format.ts
└─ modes/
   ├─ context.ts      ModeContext: what the modes share, including the approval each mode sets
   ├─ interaction-gate.ts  the approvals and questions of a mode, for the session made before it; until then, refusals
   ├─ extensions.ts   the skills, hooks and MCP servers, for the slash commands and --rpc
   ├─ task.ts         one task with a mode's output; errors.ts: describeError; render.ts: plain output;
   │                  swarm-table.ts: what each worker used; beside.ts: what goes on beside the agent's turns
   ├─ run-after.ts    a run that waits for something first
   ├─ permission-mode.ts  what each permission mode runs, asks or refuses (TUI and --rpc)
   ├─ approvals.ts    the gate of both: the mode, the "always" rules and the calls that wait for an answer
   ├─ interactive/    index.ts (start screen, TUI host, plain line prompt), app.ts (the TUI: state, keys,
   │                  run lifecycle, drawing), host.ts (what it needs from the program), view-settings.ts (/view: colours, background, thinking, tool output),
   │                  keymap.ts, waiting-messages.ts (typed while a task runs, and not taken
   │                  yet), setup.ts (first run), provider-form.ts
   │                  (/provider), btw-panel.ts, banner.ts (start card),
   │                  lines.ts and menu.ts (the readline prompt and its slash menu)
   ├─ print.ts        `pure "task"`: human-readable output, no TUI
   ├─ json.ts         `pure --json`: one event per line
   └─ rpc.ts          `pure --rpc`: JSON lines in, JSON lines out; rpc-requests.ts: its requests with one
                     reply (rpc-settings.ts: those about the settings, rpc-providers.ts: about one provider, rpc-agents.ts: about agents, rpc-extensions.ts: about
                     instruction files, skills and hooks, rpc-mcp.ts: about MCP servers,
                     rpc-search.ts: a search in saved conversations, rpc-workers.ts: about a swarm's workers, rpc-commands.ts: about background commands, rpc-audio.ts: speech to text), rpc-message.ts: what they share;
                     rpc-mcp-state.ts: how the MCP servers are, unasked; late-messages.ts:
                     messages answered before the task gets them
```

Folders import downward only: `modes/interactive/` → `commands/` → the files directly in `modes/` → `session/` → `config/` → `common/`. `cli/` and `main.ts` sit on top. The one exception is types: `modes/context.ts` names types from `cli/` and `modes/interactive/`. `check-deps` checks packages, not these folders.

`main.ts` is the only module with side effects at import time. Everything else exports functions and classes, so it can be tested without spawning a process.

## A turn, end to end

1. The front end (a mode) calls `session.stream(content)`, through `runTask` in `modes/task.ts` or the TUI's run lifecycle.
2. `AgentSession` starts `agent.stream()`, which appends the user event to the log.
3. The loop asks the `Provider` for a sample. The adapter turns the request into its API's format, streams the response, and emits `thinking` and `text` events as they arrive.
4. For each tool call, the loop validates the input against the tool's schema, and runs the permission gates (which may emit `approval_request` and wait). Once all calls are decided, `beforeTools` lets `AgentSession` save the step, and the tools run through the `Executor`.
5. Results go back to the model. The loop repeats until the model stops, a limit is hit, or the user interrupts.
6. The front end renders the live events. When the task ends, the session is saved (`session.save()`: the JSONL log and its metadata).

## Conventions

- **ESM, strict TypeScript, Node ≥ 20.** No runtime dependencies beyond `@anthropic-ai/sdk`, `smol-toml` (only in bench) and `@modelcontextprotocol/client` (only in mcp, the official MCP SDK). The SDK is used by ai's Anthropic adapter, by code's credential lookup (`config/endpoint.ts`, which reads the SDK's credential sources) and, optionally, by bench's LLM grader.
- **Errors.** Expected failures are typed (`ProviderError`, `ToolError`) and carry a message fit to show the user. Anything else is a bug and surfaces with its stack.
- **Tests.** `npm test`: `node:test`, hermetic, with scripted models, temporary directories and `@xterm/headless` for screens. `npm run test:live` runs `pure` on a real model (AGENTS.md → Tests).
- **Lint and format.** Biome, pinned in the root `package.json` and configured in `biome.json`. `npm run check` runs `biome check`, the TypeScript build, `check-deps` and `check-leftovers`, and CI runs it before the tests. `npm run format` formats.
- **Commits.** Conventional Commits, small PRs (see `CONTRIBUTING.md`).
