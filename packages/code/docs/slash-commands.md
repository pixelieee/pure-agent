# Slash commands

Type `/` in an interactive session to list the commands. The list narrows as you type; Tab completes and
Enter runs. Commands work in the TUI and in `--plain` mode. They are not available in `--json` or
`--rpc` mode.

| Command | Effect | While a task runs |
|---|---|---|
| `/help` | List the commands and the key shortcuts | Yes |
| `/model [id]` | Pick a model, or switch to `id` | Waits |
| `/effort [level]` | Pick the effort, or set it to `level` | Waits |
| `/thinking [full\|brief\|hide]` | How the model's thinking shows: in full, its latest lines, or hidden | Yes |
| `/tools` | List the tools the agent can use | Yes |
| `/status` | Show the session's settings, endpoint and credentials | Yes |
| `/resume [n\|id]` | Pick a saved session of this directory, or continue one | Waits |
| `/rename <name>` | Name this session in `/resume` and the start screen | Yes |
| `/reset`, `/clear` | Clear the conversation | Waits |
| `/exit`, `/quit` | Quit | Yes |

A command that waits says so ("/model waits for the task to finish"); press Esc to stop the task first.

## /model

With no argument, the TUI opens the model picker. It lists the models of the current provider, and of Ark
and OpenAI when their keys are set, grouped by provider and family, with the context window and effort
levels of each. The current model is selected. Left and Right set the effort for the chosen model. You
can also type an id that is not listed. In `--plain` mode, `/model` prints the same list.

With an argument:

```
/model gpt-6.2-sol               another model of the current provider
/model ark/kimi-k3               another provider and model
/model opus                      on anthropic: opus, sonnet, haiku and fable name the current Claude models
```

- The conversation is kept. The new model answers from the next task.
- Switching provider needs that provider's key. Otherwise pure says which variable is missing and keeps the
  current model.
- The choice becomes the default: pure writes the provider and model to `~/.pure/config.json`.

See [Providers and models](providers-and-models.md).

## /effort

With no argument, the TUI opens the effort picker for the current model; Alt+E does the same. In
`--plain` mode, `/effort` prints the current level.

With an argument, one of `minimal`, `low`, `medium`, `high`, `xhigh`, `max`:

```
/effort xhigh
```

If the model lists the levels it takes and `level` is not one of them, pure uses the highest level below
it, else the lowest the model takes, and says so. The choice is written to `~/.pure/config.json`.

With an Anthropic-compatible endpoint in compatible mode, effort is not sent; the picker and `/status` say
so.

## /thinking

| Form | Effect in the TUI |
|---|---|
| `/thinking` | The next view: full, brief, hide, full, ... |
| `/thinking full` | The default. Thinking streams into the transcript line by line and stays there, above the answer |
| `/thinking brief` | The latest lines (up to a third of the window, 8 at most) while the model thinks, then one `∴ Thought for 9s` line; Ctrl+O prints it all |
| `/thinking hide` | Only `∴ Thinking` while the model thinks, then the one line; Ctrl+O prints it all |

The choice is saved as `thinking` in `~/.pure/config.json`. When a model reasons without sending its
reasoning (OpenAI sends no summary for short reasoning), the line reads `∴ Thought for 3s · not shared by
the model`.

This changes only what is drawn. The model thinks the same either way. To stop pure from asking the
provider for thinking at all, start it with `--no-thinking`. In `--plain` mode, `/thinking` only reports
whether `--no-thinking` is set.

## /tools

One row per tool: its name, its permission (`read`, `write` or `exec`) and the first line of its
description. The default tools are `read`, `write`, `edit` and `shell`; `--tools` changes the set (see
[Configuration](configuration.md#flags)).

## /status

| Row | Shows |
|---|---|
| `provider` | The provider, and why it was chosen (`--provider`, `PURE_PROVIDER`, `ARK_API_KEY`, ...) |
| `model` | The model id |
| `effort` | The effort level, and whether it is sent |
| `cwd` | The working directory |
| `tools` | The tools |
| `approvals` | What `--allow` or `--yes` approves without asking, or "writes and commands ask first" |
| `endpoint` | For OpenAI and Ark: `api.openai.com`, the Ark default URL, or the variable's name (`$OPENAI_BASE_URL`, `$ARK_BASE_URL`), never its value |
| `base URL` | For Anthropic, when `ANTHROPIC_BASE_URL` is set: scheme, host and path only |
| `request` | For Anthropic: full, or compatible mode |
| `credentials` | For Anthropic: `yes` or `no` |

The permission mode of the TUI is on the status line, not in `/status`.

## /rename

`/rename <name>` shows the session under that name, instead of its first prompt, in `/resume` and in the
start screen's recent list. Later tasks keep the name. Before the first task, the name is applied when the
session is first saved. A `--session` file has no list entry, so it cannot be named.

## /resume

With no argument, the TUI opens a picker of this directory's saved sessions, newest first, with their age,
first prompt, number of tasks and model. Type to filter. In `--plain` mode, `/resume` prints the latest
15, numbered.

With an argument, a number from that list, a session id, or a unique prefix of one:

```
/resume 2
/resume 3fa9
```

pure saves the current conversation first, then loads the other one; the TUI draws its last 10 tasks. Not
available when the session was started with `--session <file>`. See [Sessions](sessions.md).

## /reset, /clear

Clear the conversation. The next task starts a new saved session; the old one stays on disk and in
`/resume`.

## /exit, /quit

Quit. pure prints how to continue the conversation (`resume with: pure -c`, or
`pure --resume <id>`).

## Text that starts with a slash

| You type | pure sends |
|---|---|
| `/model` | Runs the command |
| `//model` | The text `/model` to the model |
| `/ explain this` | The text as typed (a space after the slash) |
| `/src/app.ts is slow` | The text as typed (the first word is a path) |
| `/modle` | Nothing; pure answers `unknown command /modle · did you mean /model? · //modle sends it as text` |

An unknown command is never sent to the model. pure suggests the closest command: one that starts with
what you typed, or one at most two letters off.
