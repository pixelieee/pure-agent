# Slash commands

Type `/` in an interactive session to list the commands. The list narrows as you type; Tab completes and
Enter runs. Commands work in the TUI and in `--plain` mode. They are not available in `--json` or
`--rpc` mode.

| Command | Effect | While a task runs |
|---|---|---|
| `/help` | List the commands and the key shortcuts | Yes |
| `/model [id]` | Pick a model, or switch to `id` | Waits |
| `/effort [level]` | Pick the effort, or set it to `level` | Waits |
| `/provider` | Set a provider's endpoint and key, or add a provider | Waits |
| `/view [setting value]` | Pick how thinking, tool output and colours show, or set one | Yes |
| `/narrate [on \| off]` | Remind the model to say what it does while it works | Yes |
| `/status` | Model, usage, cache hits and context | Yes |
| `/tools` | List the tools the agent can use | Yes |
| `/shells [stop <id>]` | List the commands that run in the [background](permissions-and-security.md#background-commands), or stop one | Yes |
| `/skills [reload]` | List the [skills](skills.md), or look for them again | Yes |
| `/memory [accept <n> \| drop <n> \| undo]` | Show the [memory](memory.md) files, their sizes, how to edit them, and what the model [suggests](memory.md#suggestions); accept or drop a suggestion; `undo` takes the last change back, yours or [the model's](memory.md#what-the-model-keeps) | Yes |
| `/remember [--global] <text>` | Keep a fact or preference for later conversations in this project, or in all ([Memory](memory.md#remember)) | Yes |
| `/skill:<name> [text]` | Run a skill: your text with its instructions | Yes, as [a message](keybindings.md): it goes to the running task, or after it |
| `/mcp [approve \| reconnect <name> \| reload]` | List the MCP servers, approve this project's, connect one again, or read their files again ([MCP servers](mcp.md)) | Yes |
| `/hooks [approve]` | List the hooks, or approve this project's ([Hooks](hooks.md)) | Yes |
| `/review [--base <branch> \| --commit <rev>] [focus]` | Review uncommitted changes, a branch or a commit with a fresh read-only agent; the findings join the conversation | Waits |
| `/compact [focus]` | Summarize the conversation to free context; the text after it says what to keep | Waits |
| `/btw [question]` | Ask a side question about the conversation without adding it; bare, show the last answer | Yes |
| `/new` (`/clear`) | Start a new conversation; this one stays in `/resume` | Waits |
| `/resume [n\|id]` | Pick a saved session of this directory, or continue one | Waits |
| `/rename <name>` | Name this session in `/resume` and the start screen | Yes |
| `/exit` (`/quit`) | Quit | Yes |

A name in brackets is another name for the same command; it shows in the menu only when you type it.

A command that waits says so ("/model waits for the task to finish"); press Esc to stop the task first.

## /model

With no argument, the TUI opens the model picker. It lists the models of the current provider, of your own
providers and of `openai` when their keys are set, grouped by provider and family, with the context window and
effort levels of each. A provider's heading says which API format it speaks. The current model is selected.
Left and Right set the effort for the chosen model. If the switch fails, the current model keeps its effort.
You can also type an id that is not listed. In `--plain` mode, `/model` prints the same list.

With an argument:

```
/model gpt-6.2-sol               another model of the current provider
/model deepseek/deepseek-chat    another provider and model
/model opus                      on anthropic: opus, sonnet, haiku and fable name the current Claude models
```

- The conversation is kept. The new model answers from the next task.
- Switching provider needs that provider's key. Otherwise pure says which variable is missing and keeps the
  current model.
- The choice becomes the default: pure writes the provider and model to `~/.pure/config.json`,
  unless a provider has [settings for this session only](providers-and-models.md).

See [Providers and models](providers-and-models.md).

## /effort

With no argument, the TUI opens the effort picker for the current model; Alt+E does the same. In
`--plain` mode, `/effort` prints the current level.

With an argument, one of `minimal`, `low`, `medium`, `high`, `xhigh`, `max`:

```
/effort xhigh
```

If the model lists the levels it takes and `level` is not one of them, pure uses the highest level below
it, else the lowest the model takes, and says so. The choice is written to `~/.pure/config.json`,
unless a provider has [settings for this session only](providers-and-models.md).

With an Anthropic-compatible endpoint in compatible mode, effort is not sent; the picker and `/status` say
so.

## /provider

Lists your providers, each with the API format it speaks and whether its key is set (never the URL or the
key); `openai` is among them while `OPENAI_API_KEY` is set. Pick one to set its base URL and key. Below them,
pick an API format (OpenAI Chat Completions, OpenAI Responses or Anthropic Messages) to add an endpoint that
speaks it. Enter a name, base URL and key, then pick a default model or type its id. If the endpoint lists
no models, pure says why. If a listed id is empty or contains whitespace, pure shows an error and keeps
the picker open so you can choose or type another id.
One field at a time; Enter on an empty field keeps what is there, Esc goes back a step. A new provider can't take
the name of one you have or of a built-in one, in any case: pick the existing one in the list to change it. When you
give an existing provider a new base URL and keep its key, that key goes to the new URL; the key step says so.

The key is typed or pasted hidden: it is never drawn, never goes into the prompt history, the transcript or
the session log. The last step asks where to keep it:

- **Save it**: keys and a built-in provider's endpoint go to `~/.pure/credentials.json` (private to you), a
  new provider to `providers` in `~/.pure/config.json` with `keyEnv` set to `<NAME>_API_KEY` (`my-api` gives `MY_API_KEY`).
  When that variable is taken by a built-in or another provider, set in your environment or already in
  `credentials.json`, or when either of them has the `<NAME>_BASE_URL` that goes with it, pure picks another:
  `openai-api` gives `OPENAI_API_API_KEY`. A key typed for a provider whose own `keyEnv` is shared, does not end in
  `_API_KEY`, is set in your environment, or has such a `_BASE_URL` moves to another variable too, and `keyEnv`
  changes with it. The key saved under the old name goes from the file, with a base URL saved beside it, unless another provider uses it.
  Your environment still wins over what you save for `openai`; pure says so when that is the case.
  `openai`'s endpoint and key are saved together. If you change only the endpoint and the key comes from your
  environment, the endpoint is set for this session only: pure does not copy your key to disk unasked.
- **This session only**: nothing is written to `config.json` or `credentials.json`, and the default provider and model
  you saved stay. If you later choose **Save it** for that provider, the key and URL you typed are saved with it.

pure then switches to that provider (its default model, or the model picker when it has none). The
environment still wins over the saved file, and a saved endpoint is used only with the key it was saved with (see
[Keys and logs](permissions-and-security.md#keys-and-logs)). In `--plain` mode, `/provider` says where to set them instead.

## /narrate

`/narrate on` reminds the model to say what it does while it works: before its first call, and after a while without a word.
`/narrate off` stops that, and `/narrate` says which it is. It applies at once, also while a task runs, and is saved as `narrate` in
`~/.pure/config.json`. It is off in a terminal; a client that uses `--checklist` has it on unless the setting says otherwise.
A session with the `core` preset or `--tools` has no such reminders, nor has a run that nobody reads along: one-shot without a
terminal, `--json`, and the workers of a swarm.

## /view

`/view` opens a picker like the effort row: ↑↓ choose the setting, ←→ its value, Enter applies them all,
Esc leaves them as they were. Changes apply at once, also while a task runs, and are saved in
`~/.pure/config.json`, unless a provider has [settings for this session only](providers-and-models.md).

| Setting | Values |
|---|---|
| Colours (`scheme`) | `pure` (the default): white, warm greys and champagne gold. `classic`, `one-dark`, `dracula`, `tokyo-night`, `catppuccin`, `github`, `nord`, `gruvbox`, `rose-pine`, `monokai`: after the editor themes of those names. ←→ shows each at once; Esc puts the last one back. `PURE_SCHEME` overrides it |
| Background (`theme`) | `dark` or `light`, for the terminal's background. Lines already printed keep their colours |
| Thinking (`thinking`) | `full` (the default): thinking streams into the transcript and stays there. `brief`: its latest lines (a third of the window, 8 at most), then one `∴ Thought for 9s` line. `hide`: only `∴ Thinking`, then the one line. Ctrl+O shows folded thinking |
| Tool output (`toolOutput`) | `full`: all of it. `brief` (the default): a tool card shows its first lines; Ctrl+O expands them and collapses them again |

To set one directly: `/view colours nord`, `/view background light`, `/view thinking hide`, `/view tools full`.

A scheme colours what pure draws (accents, code, diffs, modes, the wordmark); the terminal's own text and
background stay as they are. In 16 colours (`theme: "ansi"`) the terminal's palette is used instead.

When a model reasons without sending its reasoning (OpenAI sends no summary for short reasoning), the line
reads `∴ Thought for 3s · not shared by the model`. The view changes only what is drawn. To stop pure from
asking the provider for thinking at all, start it with `--no-thinking`. In `--plain` mode, `/view` only
says where the settings live.

## /tools

One row per tool: its name, its permission (`read`, `write` or `exec`) and the first line of its
description. The default tools are `read`, `write`, `edit`, `shell` with `shell_output` and `shell_stop`, and `agent` ([sub-agents](subagents.md)); `--tools` and the `core` [preset](configuration.md#presets) change the set (see
[Configuration](configuration.md#flags)).

## /status

```
model       openai/gpt-6.3-astra · high
via         $OPENAI_BASE_URL · OPENAI_API_KEY
session     2 tasks · 5 model turns · e931f145
tokens      41k in · 1.2k out
cache       71% hit · 29k of 41k input read from cache
context     12k of 1M · 1%
approvals   writes and commands ask first
```

| Row | Shows |
|---|---|
| `model` | Provider and model, and the effort (`effort not sent` in compatible mode) |
| `via` | Where requests go: `api.openai.com`, a variable's name (`$OPENAI_BASE_URL`), `providers.<name> in config.json`, or for Anthropic the base URL's scheme, host and path; then why this provider was chosen. Never a private URL |
| `session` | Tasks and model turns in this conversation, and the saved session's id |
| `tokens` | Input (cache reads and writes included) and output tokens, over the conversation, with its compactions and the sub-agents of its finished tasks, but without `/review` and `/btw` |
| `cache` | The share of input tokens read from the provider's prompt cache |
| `context` | The size of the last request, against the model's context window when known |
| `AGENTS.md` | The [instruction files](instructions.md) in use, and how many were over the budget |
| `memory` | The [memory](memory.md) files in use, when there are any |
| `approvals` | What `--allow` or `--yes` approves without asking, or "writes and commands ask first" |

For Anthropic, `request` shows compatible mode when it is on, and `credentials` when none were found. The
tools are in `/tools`; the permission mode is on the status line.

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

## /review

Have a second agent review a change. It starts with an empty context, so it doesn't review its own reasoning,
and it can read and search files but not edit them or run anything, so it asks for no approvals.

```
/review                                   uncommitted changes: staged, unstaged and new files
/review --base main                       everything since this branch left main, the working tree included
/review --commit HEAD~1                   one commit
/review --base main error handling only   text after the target is what to look at
```

pure collects the diff with git (your diff driver, colours and pager settings don't apply) and gives it to the
reviewer with the project's instruction files. A diff over 100 KB stays out of the task: the reviewer
reads it in parts with a `diff` tool that holds it in memory, so nothing is written to your repository.

The answer lists findings by priority, from P0 (blocks a release) to P3 (minor), each with the file and lines,
and a verdict:

```
Review of uncommitted changes · incorrect · 2 findings
The new retry loop never ends when the server keeps returning 503.

[P1] Stop the retry loop after maxRetries — src/net/client.ts:88-91
  The loop resets `attempt` on every 503, so …
```

The review is added to the conversation as a notice, so the next message can say "fix the P1". It runs on the
session's model and waits for a running task, like `/compact`.

## /swarm

Split a task among workers that run at the same time. See [Swarm mode](subagents.md#swarm-mode).

```
/swarm fix the failing tests, one worker per package   start the task in swarm mode
/swarm                                                 list the workers: state (or what one waits for), turns, tokens
/swarm tell parser use the old date format             write to a worker that is at work
/swarm stop parser                                     stop one worker; its conversation is kept
```

`tell` and `stop` work while the task runs, and the agent learns of both. A worker that ends before it has read your message goes on with
it; when it can't, or you stopped it, you get the message back, and the agent does not get it. `tell` needs the name of a worker: `/swarm tell me
what they found` is a task. While there are workers, `/swarm stop` with at most one word after it is never a task, and
`stop` or `tell` with a part missing shows how to write it.

Swarm mode stays on until `/new` or `/resume`.

## /compact

Summarize the conversation and go on from the summary. What the model sees afterwards: the summary, your
earlier messages quoted word for word, skills it had loaded, and the most recent part of the conversation as
it was (about 20,000 tokens, or a fifth of the context window when that is smaller). Your messages are quoted
newest first within that same size; a message that crosses it is cut and marked `[cut]`, and the older ones are
counted in a closing line. Skills come back at up to 5,000 tokens each and 25,000 in all: a cut one says so, and
those left out are named so the model can load them again. Instruction files are read again. Text after the
command says what the summary should keep:

```
/compact
/compact the failing test names and the fix we chose
```

It takes one model request, and prints the size before and after (`compacted · 120k → 21k tokens`). Messages
you send meanwhile wait for it. The session file keeps everything; `/resume` and `pure -c` go on from the
summary. A `PreCompact` hook can add instructions or refuse ([Hooks](hooks.md)).

pure also compacts on its own, in every mode and in a swarm's workers, in two cases. When the model list gives the context window, it compacts before
a request once the conversation passes the window less a reserve (16,384 tokens or 15% of the window, whichever
is more; the `compaction` setting in [Configuration](configuration.md) changes it or turns it off). And when a
request no longer fits, it compacts once and sends it again. The transcript shows `Compacting the conversation`
and then a rule with the sizes before and after. An automatic compaction that fails lets the request go as it
is; after three failures in a row, or three compactions within three model turns of each other, it stops (the
transcript says so) until `/compact` works or the task ends. If the request still does not fit, the
task stops with `the conversation no longer fits <model>'s context window`; `/compact` with a narrower focus,
or `/new`, gets you going again. When the model list gives the context window, each request also asks for no
more output than fits in it.

## /btw

`/btw <question>` asks about the conversation so far without adding to it, also while a task runs:

```
/btw which file had the retry setting?
```

- **The request.** It is sent as the next turn would be (same model, system prompt and tools), so it reads
  the prompt cache and costs little.
- **No tools run.** If the answer needs a file read or a command, the model says so; ask in the main
  conversation then.
- **During a task.** Calls of the current turn that have not finished show to it as still running.
- **The panel.** The answer shows in a panel in place of the input:
  - Esc closes it, and cancels the request if the answer is still coming.
  - ↑↓ scroll a long answer.
  - An approval from the task shows over it.
- **Nothing is kept.** Nothing goes into the transcript or the saved session. `/btw` alone shows the last
  answer again, and `/status` counts the side questions and their tokens.

## /new

Start a new conversation (`/clear` does the same). The next task starts a new saved session; the old one
stays on disk and in `/resume`.

## /exit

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
