# Changelog

All notable changes to `@pure-agent/code` (the `pure` command) are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `move_to_background` over `--rpc`: the command that the task waits for goes on in the background, as with Ctrl+B in the terminal.
- `--rpc` and `--json` have the event `waiting`: the model has ended its turn, and the task only waits for background commands or workers. An
  `aside` with `steer` has no answer beside it then, as the task answers at once.
- A queued message goes to the model once the task only waits for background commands or workers. It waited for their end.
- Ctrl+B sends the shell command that the task waits for to the background, and the model goes on. At other times it moves the cursor, as before.
- Enter twice stops the task and sends, and its background commands go on, as does the command that it is at. `interrupt` of `--rpc` has
  `keep` for that. Esc stops everything as before.
- A message to the running task no longer waits for the end of a shell command: after 3 seconds the command goes on in the background. An
  answer at once (`/btw`, `aside`) knows which commands run and what they printed last.
- Background commands, in an interactive session and over `--rpc`: the model can let a shell command go on while it does something else,
  and is told when it ends. `/shells` lists them and stops one; over `--rpc` there are `background_command` lines and the requests
  `background_commands` and `stop_background_command`. What they print is kept in `~/.pure/command-output/` for 7 days.
  The question before a command says when it runs in the background or goes on after the task.
- `/skill:<name>` in a message to the running task: it goes to the task with the skill's instructions, in the terminal and over `--rpc`
  (`steer`, and `aside` with `steer`). In the terminal it waited for the end of the task, and over `--rpc` it was plain text.
- `--rpc` and `--json` have the event `call_writing`: the pieces of a tool call while the model writes it, so that a long file or page is
  seen as it grows and not only when it is whole.
- `--rpc` and `--json` have the event `call_written`: a tool call that the model has written, told of when the next call of the
  same reply begins, with the Anthropic and Responses formats also when text or another item follows. A list of steps can be shown before the long file that is written after it.
- `"stream": true` in an `aside` over `--rpc` sends the words of the answer as they come, in `aside_text` lines.
- The model says what each shell command is for, in your language: `description` in the input of `shell`, for a client of `--rpc` to show
  as the title of the step. Where you are asked, the command itself is shown as before.
- With `--checklist` the model is reminded of the list with your message, when it works without one, and when the list has not changed for long.
- `/narrate on` and `/narrate off`, and the setting `narrate`: whether the model is reminded to say what it does while it works. Off in a
  terminal, on for a client that uses `--checklist`.
- With `--checklist` the model is reminded to talk with you: before its first call, also in a long conversation, and when it has worked for a
  while without a word.
- Swarm mode: a worker can build on others (`after`). It waits for them, starts by itself when they have finished, and gets what they said
  last. A worker past the limit of busy ones waits for room instead of being refused. `--rpc` and `--json` have the event
  `subagent_queued`, and `workers` the state `queued` with `after`.
- Swarm mode: a worker knows who else works beside it and on what, and ends with a short message. The lead gets the start
  and the end of one over 6,000 characters (was the last 32,000), reads the rest with its new tool `report`, also of an earlier task, and learns which files the
  worker changed also when it finished.
- `askInPlan` in the declaration of an MCP server names tools that ask you in plan mode instead of being refused, each time. It
  counts in `~/.pure/mcp.json` and `--mcp-config` files; a project's `.mcp.json` can't set it.
- Memory: pure gives the model the facts and preferences that you write in `~/.pure/memory.md`, and for one project in
  `~/.pure/projects/<project>/memory.md`, up to 4 KiB each. `/memory`, and `memory` over `--rpc`, show the files.
  `"memory": false` or `--no-context-files` turns it off.
- `/remember <text>` adds a dated line to the project's memory, with `--global` to the one for all projects, and `/memory undo` takes
  it out again; over `--rpc` it is `remember` and `forget`, and `restore_memory` puts a line back that was taken out. What looks
  like a key or a password is refused.
- The model keeps memory with the `remember` tool: it adds a line, and corrects or takes out one of its own that is no longer so, at most three
  for each of your messages, and only in the memory of this project. pure shows each, and `/memory undo` takes them back, the last first; over `--rpc` it is `saved` in `memory`, and
  `undo_memory`. It does so only while nothing in the conversation came from elsewhere, such as an MCP server, a web address or a file
  outside the project. Otherwise, for all projects, in plan mode, and always with `"memory": "ask"`, it can only suggest a line, which waits, with the conversation and the
  outside sources it comes from, until you `/memory accept` or `/memory drop` it; over `--rpc` that is `accept_memory` and `drop_memory`.
- Memory files are protected paths: the model's `write` and `edit` always ask before they change one.
- `--rpc` clients can search the saved conversations of one or more directories: `search` gives a line around the words, and the
  place in the conversation.
- `save_hook` and `remove_hook` over `--rpc` add, change and remove your own hooks; the next task goes by them.
- Saved conversations, `--json` and `--rpc` say which provider gave each answer, and when (`provider` and `time` of
  `model_response`); the `children` of `done` have their provider, model and time.
- `user_instructions` and `save_user_instructions` over `--rpc` read and write your own `AGENTS.md`.
- `"enabled": false` turns a hook off, and `enable_hook` over `--rpc` does it for your own. `hooks` gives your own hooks an `id`.
- `skills.disabled` in your config.json turns skills off by name, and `enable_skill` over `--rpc` changes it.
- `revoke_hooks` and `revoke_mcp` over `--rpc` take the approval of a project's hook or MCP server back.
- `save_mcp` and `remove_mcp` over `--rpc`: add, change, turn off and remove servers in your `mcp.json`. A change that was made
  meanwhile is not overwritten.
- `/mcp reload`, and `reload_mcp` over `--rpc`, read the declarations of the MCP servers again: new servers start, and those that
  are gone, turned off or changed close. A project's server that was edited can now be approved without starting pure again.
- On macOS and Linux `plan` mode runs bash commands that surely only read files in the working directory, such as `ls`, `grep`
  and `find`, so that a plan can be made from what is there.
- The menu that opens at `/` offers your skills as `/skill:<name>`, and a misspelt skill name gets a suggestion.
- `--rpc` clients can have a recording written down: `transcribe` sends it to the provider and the speech model that the
  client names, with the provider's own key and address, and replies with the words.
- `~/.pure/mcp.json` can name environment variables: `${NAME}` and `${NAME:-default}` stand for their values, so a key need not
  be in the file. A project's `.mcp.json` gets no values. A `${` that is meant as it stands, as in a script in `args`, is
  written `$${`.
- MCP files written for other programs work: a key that pure does not know is ignored with a warning and the server still
  starts, `"disabled": true` turns a server off, and `"type": "streamable-http"` is `http`. One that limits the tools, such as
  `disabledTools`, or that is nearly one of pure's, such as `enable`, keeps the server from starting.
- A server in your own files that can't be started as it is declared is listed by `/mcp` with the reason, and keeps its name: a
  project's server can't take it.
- `mcp` of `--rpc` has what your own servers run, with only the names of their `env` and `headers`, and what is wrong in the
  files.
- `--rpc` tells how each MCP server is, at the start and at every change, in `mcp_state` lines.
- Your own agents (`~/.pure/agents/*.md`) can have a `model`, with its provider, and an `effort`, for sub-agents and for a
  swarm's workers. In a project's agent files both are ignored with a warning; before, such a file was skipped.
- `--rpc` clients can list the agents that a sub-agent or a worker can be (`agents`), give one another model or effort
  (`set_agent`), and write or delete your own in `~/.pure/agents` (`save_agent`, `remove_agent`).
- The `agents` setting (user file only) gives a built-in agent, or one of your own, a `model` and an `effort` by name.
- `--rpc` clients can compact the conversation, as `/compact` does: `compact`, with an optional `focus`.
- `--rpc` clients can read and change your settings: `settings` gives each value in effect, where it comes from and your own
  beside it, and `save_settings` changes single fields of `~/.pure/config.json`. It takes only values that pure starts with.
- `--rpc` clients can list the instruction files with those that were skipped and why (`instructions`), and list the skills or
  look for them again (`skills`).
- `--rpc` clients can list the hooks and the MCP servers with their tools (`hooks`, `mcp`), approve a project's (`approve_hooks`,
  `approve_mcp`) and connect a server again (`reconnect_mcp`). An approval names what was shown by its hash, and is refused when
  that has changed.
- `--rpc` clients can approve a call for good, as "Yes, always" in the TUI does: `approve` takes `always`, and
  `approval_request` says what it would cover.
- `--rpc`: a mode that is `set` also decides about the calls that wait for an answer.
- "Yes, always" also answers the other calls that wait and are covered, such as those of a swarm's workers.
- "Yes, always" for a command that chains others (`git diff && echo a && cat b`) makes a rule for each of them, and
  another chain runs unasked when each of its commands is covered. In bash only, and only when pure understands the whole
  command.
- `--rpc` clients can have the model give a conversation a short name, in place of its first prompt: `name`. It is asked only
  then, and never replaces a name that was given.
- The rows of a swarm's workers show the command or file of the call that runs, and for how long; `workers` over `--rpc` has them
  as `detail` and `since`. The lead is told when nothing came from a worker for 5 minutes, so that it can stop it.
- `/swarm stop <worker>` and `/swarm tell <worker> <message>`: step in with one worker while the task runs.
- `--rpc` clients can list a swarm's workers (`workers`) and read what one did (`open_worker`), also in a conversation that was
  opened again. A worker has a `title`, a few words of the lead on its task, also in `subagent_start`.
- `--rpc` clients can write to a swarm's worker or stop it: `steer_worker`, `stop_worker`.
- `--rpc` clients can turn swarm mode on and off with `set` (`swarm`), and `state` says whether it is on.
- `user` events with a message to a swarm's worker at work (`steer`) say who wrote it: `by` is `user` or `lead`.
- `subagent_start` events have the `role` of the sub-agent or worker.
- `--rpc`: `prompt`, `steer` and `aside` take pictures (`images`).
- `--rpc --checklist` gives the model a `checklist` tool, so that a client can show the steps of a task and how far each is.
- `--rpc` clients can ask side questions, as `/btw` does: `aside`. With `steer`, a message sent while a task runs is answered
  at once and then given to the task.
- `--rpc` clients can set up a provider: without credentials, `ready` has `needsSetup`, and `setup` takes a key or an
  endpoint, for this process or saved. `providers` says which are configured. Neither shows a key or a base URL.
- `pure --rpc --save` saves its conversations as sessions, as the TUI does, so that `sessions` lists them and `open` or
  `pure -c` continues them.
- `--rpc` clients can set the permission mode, also while a task runs: `set` takes `mode` (`ask`, `accept-edits`, `plan` or
  `auto`). It starts as `ask`, as before, whatever the `mode` setting says.
- `--rpc` clients can ask for the session's state, the models and the saved sessions, and change model or effort, continue
  a saved session and name it: `state`, `models`, `sessions`, `set`, `open` and `rename`. Any message may carry a `req`,
  which its reply or error repeats; `reset` with one answers with the state. `ready` also has `effort` and `session`. See
  `docs/json-and-rpc.md#requests`.
- Swarm mode: `/swarm <task>` and `--swarm` let the agent split a task among workers that run at the same time, each
  its own `pure` process with its own saved conversation. Workers' approvals come to you, `/swarm` lists what each one
  used, and the `swarm` setting limits how many are busy and the tokens they may use. See
  `docs/subagents.md#swarm-mode`.
- A `shell` setting (user file only) picks the shell the `shell` tool runs in.
- The first-run setup lists the providers already in the settings, to use one at once, and adds an endpoint on the
  spot, by its API format, next to the official OpenAI and Anthropic keys. Until one is chosen, the start card and the status line say `no model yet`.
- `--rpc` clients can forget a provider: `remove_provider` removes its saved key, and the entry of one of your own. The reply
  says what stays and why (`environment`, `shared` with another provider, or `unused`: saved, but no provider names it), and
  which provider is in use then.
- Gemini can be a provider of your own through Google's Chat Completions endpoint, tool calls included, which has not been
  tried with the endpoint itself yet; see [Your own providers](docs/providers-and-models.md#your-own-providers).
- `--rpc` clients can ask a provider for its model list before the first message: `check_provider` says how many models it
  has, or what is wrong with the key or the address.
- `usage` over `--rpc`: the tokens that the saved conversations of all projects used, by day, provider and model, and the
  conversations that used most.

### Changed

- What swarm workers report is given to the model before a message of yours that waits with it, and no longer after it.
- Where the output of a shell command is shown as it comes, the line that says that a background process is still running is there too.
- When a custom provider's `keyEnv` is missing from the environment but present in `credentials.json` under a name that is
  not read at start, the missing-key error says so, and that saving the key again in `/provider` moves it to a name that is:
  one like `RELAY_API_KEY`, in capitals.
- Saved conversations append new events in place when the log on disk has not changed, instead of rewriting and hashing
  the whole file at every step; a failed append rolls back, and rewrites or hard-linked logs still replace atomically.
- Skill frontmatter flags (`disable-model-invocation`, `user-invocable`) now accept only `true`/`false`, `yes`/`no` or `on`/`off`
  (case-insensitive): a skill with another value such as `1`, `y`, `null` or nothing is skipped with a warning. Double-quoted
  frontmatter strings in skills and agents decode JSON escapes (falling back to `\"` and `\n`), and indented continuation lines
  work on any key (including an agent's `tools`).
- A task has no limit of model turns unless you set one with `--max-turns`. It stopped after 100.
- A swarm's worker that stops at a limit before it has read a message goes on with it, as one that finished did. What you wrote to a
  worker and nobody has read goes back to you (`unread` in the event `subagent_end`); the agent that leads the swarm does not get it.
- In the TUI, Enter while a task runs sends the message to the task, which gets it at its next step; Ctrl+Enter queues it for
  after the task. `"enterWhileRunning": "queue"` in your settings gives the keys their former meaning.
- `UserPromptSubmit` hooks also run for a message sent into a running task. A refused one does not reach the task, which goes on.
- On Windows a hook's command that is a string runs in bash, as the commands of the `shell` tool do, and in PowerShell where
  there is no bash. A hook written for PowerShell needs `"shell": "powershell"`. In bash a path with backslashes needs quotes
  (`node "C:\hooks\guard.js"`) or `/`, `$env:NAME` is `$NAME`, `cmd /c` is `cmd //c`, and there is no `$input`; a hook that has
  one of these is reported at the start and fails instead of running, and so does one that bash cannot read. A variable without
  a value fails such a hook: write `${NAME:-}`, or add `"shell": "bash"`. So does a command that bash does not find, and one of
  PowerShell such as `Get-Content` or `cat -Raw` is reported at the start. `sh` and `bash` as a hook's `shell` meant the first
  one on PATH, and are the bash of the `shell` tool now. `/hooks`, and `hooks` over `--rpc` as `defaultShell`, show the shell
  of a hook that names none.
- A project's hook is checked for its approval before its matcher.
- On Windows the approval of a project's hook also covers the shell that it runs in, so hooks whose command is a string and names
  no `shell` have to be approved again.
- A failed hook shows more than the first line of its error output, and a matcher such as `Bash.*`, which does not match
  pure's `shell`, is reported at the start.
- `/mcp approve` starts the servers that it approves together, no longer one after the other. One that is declared anew and read
  again (`/mcp reload`) meanwhile waits for its own approval.
- With `--trust-hooks`, a swarm's workers run the project's hooks that the lead trusts as they are when the worker starts.
- On Windows an approval holds for the directory in whatever case its path is written.
- With `--trust-project-mcp`, a swarm's workers start the project's servers that the lead has.
- **When the provider you chose can't be used, pure no longer goes on with another key that it finds.** This holds for a provider
  that is saved, or named by `-P`, `-m`, `PURE_PROVIDER` or `PURE_MODEL`, and lacks its key or is not there. A one-shot run,
  `--json` and `--plain` end with exit code 2 and say what is missing; the TUI opens the setup; `--rpc` starts with `needsSetup`
  and the reason as `problem`, in `ready` and `state`. A script that relied on the other key has to name its provider.
  The same holds when your `config.json` can't be read, or its `provider` is no name, and no flag or variable names one.
- `PURE_MODEL` without a provider's name goes to the provider that the saved model names, as `-m` does.
- `/model corp/some-model`, and `set` over `--rpc`, are refused when `corp` is no provider and an official API is in use, or when
  its entry has a mistake.
- A provider or model in a project's settings that can't be used here is ignored with a warning that names the file.
- `-m corp/some-model` is an error when `corp` is no provider that is set up and the model would go to the official Anthropic or
  OpenAI API.
- `save_settings` over `--rpc` refuses a `provider` whose key is not there yet, and says so: save the key first, with `setup`.
- A `shell` or `scheme` setting that names something which is not there, and a missing directory in `skills.paths`, are said at the
  start. A `config.json` that is not valid JSON is reported with the line and column of the problem.
- The approval of a project's hook also covers scripts written as `/c/project/x.sh`, `~+/x.sh` or `/proc/self/cwd/x.sh`.
- When you refuse a call with a reason, the model is also told that you refused it and that it did not run. The same for
  `approve` with a `reason` over `--rpc`.
- Those MCP calls of a swarm's worker that ask, ask each time: "Yes, always" is not offered for them, and one given for the session's own calls
  does not cover them.
- A project's `skills.paths` can only name directories of its repository, and they are searched after yours.
- With no provider set up, the error of a task also says how to use another one than Anthropic.
- An MCP server over HTTP that has restarted goes on working: pure opens a new session when the old one is refused. One that
  can't be reached is shown as disconnected, and the next call connects again.
- An MCP server that does not start is named with the reason when pure starts, in the transcript or on stderr, and the model
  hears of it when it looks for a tool that is not there.
- `--rpc` writes `ready` at once, no longer after the MCP servers: one that did not answer held it back for a minute. The first task
  waits for them instead, at most until 10 seconds after the start (`PURE_MCP_WAIT`). With `--swarm` such servers are used as deferred. `tools` in `ready` no longer has the tools of a server with
  `"exposure": "direct"`; `mcp_state` has them.
- The `mode` in a project's `.pure/config.json` counts only when it is as strict as yours or stricter: `plan`, then `ask`,
  `accept-edits`, `auto`. Any other is ignored with a warning.
- The `skills.paths` of a project are added to yours instead of replacing them.
- `/hooks` and `/mcp` show all of what waits for approval: the whole command, URL and arguments, and every other field,
  with characters that show nothing written out.
  `/hooks approve` and `/mcp approve` approve what was listed, and nothing when something was not, or has changed since.
- When a project declares an MCP server with the name of one of yours, it can turn yours off or make it `deferred`. It no
  longer changes `enabled` or `exposure` the other way.
- `@` and `/review` read a repository with fixed git settings: no file monitor, hooks, text conversion or signature check
  of its own, and `/review` fetches nothing in a partial clone.
- The approval of a project's hook covers every file of the repository that its command names, however the command is written:
  behind a quoted variable, in a chain, without its extension, as an option's value. `/hooks` lists them, and says when there
  are none. Approved hooks that name a file need approving once more after this update.
- A project's MCP servers run in the repository root, or in their `cwd` from there, wherever in it pure was started. `/mcp` shows
  the directory of one that waits for approval.
- More characters that show nothing are written out in the output of pure, such as `\u3164`; so are the control characters in
  its warnings and in the errors of MCP servers.
- "Yes, always" allows only the commands of a short list with other arguments: plain readers such as `cat` and `grep`, git's
  reading subcommands, and the usual test, build and check commands ([the list](docs/usage.md#approvals)). Every other
  command is allowed only as written. So these ask again when an argument changes: `git add`, `git commit`, `git clone`,
  `git config`, `npm exec`, `uv run` (also `uv run pytest`), `poetry run`, `docker run`, `make`, `rm`, `cp`, `curl`,
  `tsc` without `--noEmit`, a test command with a file that is not named as a test, and in PowerShell `Get-Content`.
  `npm run build` allows that script, no longer every `npm run`. The prompt marks what may have other arguments:
  `npm test …, npm ci`.
- Programs are looked up on PATH only: those of hooks and MCP servers, the `shell` setting, and the git behind `@` and
  `/review`. A hook or a server that is a program in the project needs its path, such as `./tool`; so does a program that a
  hook runs through `cmd.exe` (`.\tool`).
- In `--json`, `--rpc` and hooks the tool calls of a sub-agent have ids of their own (`#2#call_1_0`). Those of a swarm's
  worker have them in `--json` and `--rpc` (`docs#1#call_1_0`); take the worker's name from `agent`.
- `/provider`, the `/model` picker and `/status` say which API format each provider speaks (OpenAI Chat Completions,
  OpenAI Responses, Anthropic Messages). `/provider` adds an endpoint by picking its format first, asks it
  for its models to pick the default one from (it had to be typed), and lists `openai`
  only while `OPENAI_API_KEY` is set.
- On Windows, the `shell` tool runs Git Bash when it is installed, and Windows PowerShell only without it.
- The `edit` tool takes several replacements in one call (see `@pure-agent/core`); the approval preview shows each
  one, clipped on its own. Hook scripts see `tool_input.edits` in place of `old_text` and `new_text`.
- The approval prompt shows the whole command, or the whole change of an edit: long lines wrap, and a command that is too long
  for the window shows its start, its end and how many lines are hidden. The question names the file that a path with `..`
  comes to. Characters that show nothing are written out (`\u3164`).

### Fixed

- A key typed in `/provider` for a provider whose `keyEnv` ends in `_BASE_URL` (such as `RELAY_BASE_URL`) now moves to a
  `*_API_KEY` variable instead of being saved under `*_BASE_URL` and ignored at the next start; a key saved that way is removed. A new key for one
  provider no longer removes another provider's key saved under the `*_BASE_URL` beside it.
- Saving a file retries a briefly locked rename before falling back to writing in place, and concurrent updates to a settings
  file back off within a short time limit instead of retrying without bound.
- A message sent in the last turn that `--max-turns` allows is not taken, as nothing would answer it: the TUI sends it with the next
  task. Over `--rpc` a plain `steer` is then in no log, so the client has to send it again. It was logged as if it were taken.
- Oversized MCP tool outputs under `~/.pure/mcp-output/` are written asynchronously to unique files (preventing
  same-millisecond collisions) and removed in the background after 7 days (so a resumed conversation can name a file
  that is gone).
- When pure was killed while an MCP tool ran, the saved conversation names the tool, not `tool_call`, for the lost call.
- Run inside an Electron app, pure keeps that app's `ELECTRON_RUN_AS_NODE` to itself: a command, a hook or an MCP server can
  start another Electron program again.
- Asked for a swarm while swarm mode is off, the model uses its own sub-agents and says how to turn the mode on, and does not
  look for another program's.
- The title of a swarm's worker is in the user's language.
- A new key for a provider whose `keyEnv` is a variable of a built-in one, such as `OPENAI_BASE_URL`, gets a variable of its own.
  It was written over the saved address.
- Saving only another model keeps what another pure has changed in that provider meanwhile.
- `openai-compatible` without a key is asked by `check_provider`, which answered `no_key`.
- Coloured lines of `/tools`, `/mcp`, `/hooks` and the like wrap between words and keep their indent in a narrow window.
- An agent's file that can't be read is skipped with a warning.
- An agent's file with its `tools` as a YAML list is skipped with a warning; before, the agent had no tools.
- Errors of your own provider with `"api": "anthropic"` name that provider and its key variable, not Anthropic's.
- `ANTHROPIC_CUSTOM_HEADERS` applies to Anthropic only, not to a provider of your own with `"api": "anthropic"`.
- `/status` says `settings` when the saved provider was chosen, not `PURE_PROVIDER`.
- A saved `openai-compatible` provider without `OPENAI_API_KEY` is used: it needs only its `OPENAI_BASE_URL`.
- Each warning about a settings file, a skill or an MCP server is one line, whatever names it quotes.
- One bad entry in `providers` no longer takes the others with it, and the warning says what is wrong with it. pure does not
  start with a model of such a provider (`-m corp/c1`), instead of sending it to another one.
- A project whose `provider` is not the one you saved is named at the start, also when you have saved none.
- A hook's text in the transcript is shown without its control characters and wrapped.
- An `mcp.json` that is not valid JSON is reported with the line and column of the problem, by `/mcp` also when there is no
  other file. A byte order mark in one is no error.
- `/mcp reconnect` starts a server that was approved in another `pure` after this one started.
- `/mcp reconnect` tries again at once after a failure, and once it is connected the failures before no longer count.
- A command that prints without end (`yes`) no longer crashes pure after a few seconds. The live output of a command, also in
  `--json` and `--rpc`, stops after a million characters.
- The error of an MCP server has marks such as `<args[1]>` in place of the values that its declaration gives.
- On Windows, Git's bash gets a command as it is written. One of more than about 8,000 characters was cut without an error,
  such as a long here-document; two backslashes became one; of `ls` and `pwd` on two lines, only `ls` ran.
- `server &` in a command no longer holds the task up until the timeout, two minutes by default. The server
  keeps running while pure does; once pure has ended, it ends at the next line that it prints, unless its output goes to a file.
- A server that is busy or fails for a moment no longer ends the task on OpenAI-style endpoints: pure sends the turn again also when the error comes inside the stream, and up to 10 times instead of 3 (about 40 seconds).
- Saving a model, an effort or a view no longer overwrites a `~/.pure/config.json` that is not valid JSON, which lost all of
  its settings: pure says that nothing was saved. Fields that pure does not know, or can't use, are kept as well.
- Two `pure` that save settings at the same time keep the changes of both, and a `config.json` with a byte order mark is read.
- A long task with `-p`, `--json` or `--rpc`, and a swarm's worker, compacts the conversation before it is full, as the interactive
  session does: pure now looks up the model's context window there too.
- On Windows, a command that is stopped (timeout, interrupt, or pure exiting) takes the programs behind `npm run` with it;
  they went on and held their ports.
- Saving a key replaces `credentials.json` as a whole: when pure is killed meanwhile, the old file is still there, and a key
  that another pure saves at the same time is kept.
- An approval prompt shows the change of the call it asks about, as a hook left it, and an answer goes to a call only while
  it waits.
- When a conversation with a swarm goes on in a later session, the lead is told that its workers no longer run, how far each
  came, and the last message of one whose report was lost, as when pure was killed. Before, it took them for running. Its
  workers are the ones that this conversation started.
- A conversation that goes on as a new session, because another pure saved the same one, keeps its swarm's workers.
- A swarm's worker does not start when the folder of the workers, or a file of that worker, is a link.
- The list of saved sessions leaves out one whose summary has another id than its file's name.
- When a swarm's worker fails or is stopped, the lead is told which files it had changed, which of its `write` and
  `edit` calls still ran, and what it said last. Before, a failed one left only its error.
- Two workers of a swarm that edit one file at the same time no longer lose a change.
- What the user tells a swarm's worker (`steer_worker`) reaches the lead with the worker's report. Before, the lead did not
  learn of it, and could undo what the worker had done. When a worker finishes and goes on with a message that it had not
  read, its report says so.
- `write` keeps the CRLF line endings of the file it replaces.
- A swarm worker that ends with an error after its last message, as when it can't save its conversation, counts as failed;
  the lead still gets that message. The ids of its calls are the same in every event of `--json` and `--rpc`.
- What a worker or a side question says always stays inside its notice, as text.
- Resuming the session that is already open no longer deletes the turns that another `pure` saved to it meanwhile.
- When pure is killed while a command or an edit runs, `pure -c` tells the model that the call was made and that its result is
  not known. The step used to be left out, so the model did not know of it and made the call again.
- A step with a call that may change something is saved before that call starts. The save and the call used to start at almost
  the same time, so on a slow disk a call that ran when pure was killed could be missing from the conversation.
  That goes for every call that may change something, also one that needs no approval: a tool of an MCP server with
  `autoApprove: "all"`, and a message to a swarm's worker.
- An interrupt during a slow save keeps the approved call from starting. It was seen only once the call ran.
- Saves that go on failing during a task are told, once in a task: as a note in the TUI, on stderr, or as a `not_saved` line in `--json`
  and `--rpc`. Before, pure said nothing until the task had ended.
- A save looks once more, right before it replaces the log, whether another `pure` saved the session meanwhile, and then
  goes on under a new id. Before, two saves at the same moment could cost the turns of one of them.
- The effort sent is the one shown: after a switch to a model that does not take the current level, its nearest level was
  shown but the old one was sent. Swarm workers get it too.
- After an interrupt the model still knows what it had said until then, so "use the port you just said" works.
- The model lists are asked for again when the current provider failed to answer (offline, a wrong key), or was not asked
  before a switch to it. Before, they stayed as they were until `pure` was restarted.
- A name given with `/rename` before a conversation's first save no longer goes to the session that `/resume` then opens.
- On Chat Completions hosts a new prompt no longer loses the prompt cache of the conversation when the model thinks.
- `/provider` rejects empty model ids and ids containing whitespace from an endpoint's list before saving, so
  an invalid default cannot cause other saved providers to disappear (#227).
- The model picker leaves the current model's effort unchanged when `/model` rejects a selection (#227).
- After first-run setup, or `/provider` for a provider with no default `model`, the model picker shows that provider's
  models only, and waits for its list when just other providers' lists are cached. A typed id goes to that provider;
  before, another provider with a model of the same name could get it (#227).
- In `/provider`, the model list no longer takes a typed id with spaces, Esc brings back an id you typed, and Ctrl+C
  stops a model list that is still loading (#227).
- `SessionStart` hooks run again with the next prompt when an interrupt stopped them during the first one, also after a
  change of model or effort. Before, the conversation went on without their context.
- Outside a git repository, `@` compares names with the rules of the `.gitignore` in a short time, also when a rule has many
  stars. Keys are read while a large directory is listed, which takes 10 seconds at most.
- When an endpoint quotes your API key in its error text, `pure` shows and saves `[API key]` in its place.
- An endpoint's error names the address as `[address]`, as the docs say, and `[API key]` stands for the key in base64 too. With
  the `chat` and `responses` formats, a model list or an error without an end no longer holds pure up.
- Saving a key no longer overwrites a `credentials.json` that is there but can't be read or is not valid JSON, which
  lost every saved key: it stops with a message that names the file, and a start warns that the file is not used.
- A saved `OPENAI_BASE_URL` is no longer combined with an `OPENAI_API_KEY` from the environment, which sent that key
  to the saved endpoint: a saved endpoint and its key (`*_BASE_URL` and `*_API_KEY`) are used together or not at all,
  with a line on stderr when they are not. `/provider` and the first-run setup save them together, so a key saved for
  the default endpoint removes an old saved URL. An endpoint saved without its key by an earlier version is not used.
  When the environment sets that provider's key but no endpoint, pure can't tell which endpoint the key is for: it does
  not start, and says how to settle it.
- A key typed for a provider that shares its variable with another no longer replaces the other's key: the provider
  gets a variable of its own. A late model list can no longer overwrite the catalog after provider setup (#228).
- Saving a provider also saves the key and URL typed for it earlier for this session only. Before, the next start sent
  an older saved key to the new endpoint, or had none (#228).
- Choosing "This session only" in `/provider` or the first-run setup no longer writes `~/.pure/config.json`, nor do
  later model, effort and view changes in that session. A new provider's key variable is never `OPENAI_API_KEY`,
  `ANTHROPIC_API_KEY` or another provider's (#228).
- `/provider` no longer replaces a provider when a new one is added under its name, which sent the stored key to the
  new host. Names of existing and built-in providers are refused in any case (`OpenAI`).
- A key typed in `/provider` for a provider whose `keyEnv` does not end in `_API_KEY` (`RELAY_KEY`), or is set in
  the environment, was not used at the next start. It now gets a variable of its own, and `keyEnv` changes with it.
  Where the environment still wins (`OPENAI_API_KEY`), `/provider` says so.
- A key typed in `/provider` no longer lands in a variable that `credentials.json` already holds, or whose `*_BASE_URL`
  is saved there or set in the environment. Before, it could overwrite another endpoint's saved key, bring an unused
  saved URL back into use, or not be used at the next start (#244).
- An approval or a question that comes up while you type no longer takes those keys as its answer: it waits until the
  keyboard has rested for half a second.
- A conversation is saved at each step of a task, not only when the task ends: if pure is killed or its terminal is
  closed, `pure -c` goes on from the last complete step. Before, the whole task was lost.
- A save that is cut short no longer damages the conversation: the log is written to a file beside it, which then takes
  its place. A log whose end is missing can be continued; it could not be read, or was sent with a call left open.
- Quitting in the middle of a task saves the conversation; what the task had done was lost.
- The plain prompt's slash menu shows every command again; it had cut `/exit` off.
- `save_settings` over `--rpc` takes a `shell` only when it is there: a name on PATH, or a path, on Windows also without `.exe`.
- `/hooks approve` says so when the only hooks that wait name too much to check.
- `--rpc` ends an input line at `\n` only, and `--json` and `--rpc` escape U+2028 and U+2029 in their output. Before,
  one of those characters in a message broke its line in two, and the message was lost.
- `--rpc` stops the task and saves the session when it finds, writing its next line, that the client is gone. It crashed
  instead, and a running command went on.
- Esc, `interrupt` and the 30 s connect timeout now work while a request waits for an HTTPS proxy that does not
  answer.
- The first-run setup no longer opens on every start when a provider of your own is saved and `OPENAI_API_KEY` is not set.
- `/model <provider>/<id>` to another provider, and the rebuild after `/provider` or first-run setup, lost the
  notices waiting for the next turn (`/review` findings, a changed skill set), as a same-provider switch did
  before #199 (#202).
- The start card's folder warning compares real paths, as the working folder is held: it now warns in macOS's
  `/etc` (`/private/etc`), a usr-merged Linux's `/bin`, `/sbin` and `/lib`, and a home or Windows folder reached
  through a symlink, junction or 8.3 short name. On Windows, `SystemRoot` and `windir` are read in any case, and
  an empty one is skipped (#203).
- A new key for a provider of your own replaces the saved one also when it goes to another variable; the old one stayed in
  `credentials.json`.
- `glob` and `grep` with a pattern such as `a,b.txt` no longer find everything that starts with `a`.
- `glob` and `grep` with a file pattern of many stars no longer take minutes.
- A model that sends broken JSON in a tool call is told so, instead of that a field is missing which it did send.
- The token counts in `/status` and in the `stats` of `--rpc` include compactions and sub-agents, which cost tokens as well.

## [0.1.0] - 2026-12-17

The package was called `packages/cli` until #70.

### Added

- The start card warns, in one line, when pure starts in a folder that is not a project: the home folder, a
  drive root, or a system folder (a terminal run as administrator opens in `C:\Windows\System32`). Tools reach
  everything under the starting folder.
- While a shell command runs, its last lines of output show under it, as they come, instead of only a timer.
  `--json` and `--rpc` carry them as `tool_output` events.
- `--yolo`: everything runs without asking, protected paths (`.git`, agent and editor config) too, like other
  agents' skip-all-approvals modes; the TUI starts in a `yolo` mode, which is in the Shift+Tab cycle only then.
- Presets: `--preset core` (or `"preset": "core"` in a settings file) runs pure as `@pure-agent/core` alone, with
  `read`, `write`, `edit` and `shell`, no sub-agents, no `ask_user` and no MCP servers; `code`, the default, is
  all of pure. AGENTS.md, skills and hooks apply in both. See `docs/configuration.md#presets`.
- `docs/what-pure-sends.md`: every text pure adds to the model's context (system prompt, notices, tool
  results it writes, compaction, sub-agents, `/review`, `/btw`), where requests go, and how to see the exact
  request. A test checks its quotes of the prompts in `@pure-agent/code` against the code.
- `/review [--base <branch> | --commit <rev>] [focus]`: a fresh read-only agent reviews uncommitted changes, a
  branch or a commit, collected with git, and answers with P0-P3 findings and a verdict; they are shown and
  added to the conversation as a notice.
- `pure --version` (`-v`) prints the version.
- Protected paths: writes to `.git`, `.pure`, `.agents`, `.mcp.json`, other agents' and editors' config, git
  hook managers and `.envrc` always ask, even in `accept-edits`, `auto`, `--allow write` and `--yes`; headless
  runs deny them. `--allow protected` lifts it for a run; `protectedPaths` in the user's settings adds names.
- Questions in the TUI and in a terminal: `ask_user`'s questions take the input box's place, with digits,
  ↑↓, ←→ between questions, boxes where several may be picked, a row for your own answer, and Esc to
  dismiss. Plain mode and one-shot runs in a terminal ask on a line.
- `ask_user` in `--rpc`: the model asks 1-4 questions with options; `question_request` out, `answer` in, open
  questions dismissed when stdin closes. Runs nobody watches (`--json`, one-shot without a terminal) don't get
  the tool and start with a notice to pick the reasonable option and say which.
- `/btw <question>`: a side question on the conversation so far, also mid-task, on the warm cache and with
  no tools; the answer shows in a panel and is never saved. `/status` counts side questions.
- One-shot runs are saved like interactive ones, so `pure -c` goes on after them; `--no-session` turns
  saving off in any mode. `--json`'s `done` has `sessionId` and `denied`.
- `--json-schema <json|@file>` for one-shot runs: stdout is the JSON answer alone; `done.structured` in
  `--json`; exit 1 without a valid one; a bad schema exits 2. Sub-agents answer in text.
- `--timeout <90s|30m|2h>`. One-shot runs tell the model their limits and end with a last turn without tools
  that sums up; exit 3 at either limit.
- A repeat guard: when a tool returns the same result for the same input several times in a row (failed and
  refused calls too), the model gets a notice at 3, 5, 8 and 12 repeats, and the task stops on the 13th. Per
  agent; a new prompt or a compaction starts over. The `repeatGuard` setting changes or turns it off.
- Hooks: `PostToolUseFailure` also fires for calls that were not run (`refused`); `continue: false` on a tool
  event ends the task after the current calls instead of refusing the call.
- `--append-system-prompt <text|@file>` (repeatable) adds to the end of the system prompt, after AGENTS.md, the
  skills listing and the MCP catalog; sub-agents don't get it. `-s` is now `--system-prompt` (`--system` still
  works). A task argument with piped stdin gets the input in a `<stdin>` block after it (`git diff | pure
  "review this"`); `pure -` reads the task from stdin; stdin over 10 MB exits 2.
- One-shot runs: exit status `3` at `--max-turns`, `75` for a failure that may go away (rate limit, overload,
  5xx, connection), `143` on SIGTERM (the task is interrupted and the session saved). When stdout is not a
  terminal it gets only the final answer and the progress goes to stderr; errors always go to stderr. The
  `--json`/`--rpc` error line has `retryable` (and `code` in `--json`). A write/exec call nobody can approve is
  denied with a reason that tells the model so, instead of "ask how to proceed".
- Automatic compaction past the window less a reserve; the `compaction` setting (`auto`, `reserveTokens`). The
  status line's context share comes from the agent (it drops after a compaction, `~` while estimated) and turns
  yellow 20,000 tokens before the compaction point; `/status` shows where that is.
- `/compact [focus]` summarizes the conversation to free context, and a request that no longer fits the
  model's window is compacted once and sent again. The window from the model lists clamps each request's
  output cap. `PreCompact` and `PostCompact` hooks; `SessionStart` matcher `compact`.
- The `pure` command: interactive, one-task, `--json` and `--rpc` modes (#7).
- A live slash-command menu and the session commands (#21).
- A warning when credentials are missing; Anthropic-compatible endpoints and compatible mode (#22).
- The ASCII portrait on the start screen (#23).
- OpenAI and OpenAI-compatible hosts as providers, chosen with `--provider`, a prefix on `-m`, or the keys that are
  set (#32).
- Interactive sessions on the full-screen TUI (#42).
- Saved sessions, continued with `-c`, `--resume` and `/resume` (#47).
- Model and effort pickers, and the settings files `~/.pure/config.json` and `.pure/config.json` (#48).
- A first-run setup when no key is set (#49).
- OpenAI effort levels fitted to the model (#52).
- `--pass-env` and `PURE_PASS_ENV` to let shell commands see chosen variables (#54).
- Queue, steer and interrupt-and-send while a task runs (#55, #66).
- Live thinking, status phases, token counts and a smooth reveal of streamed text (#59, #62, #63, #64).
- User documentation in `docs/` (#76, #79, #80).
- Hooks in Claude Code's format from `~/.pure/config.json` and `.pure/config.json`: project hooks run once
  approved (`/hooks approve`, bound to a hash of the hook and its scripts) or with `--trust-hooks`;
  `.claude/settings.json` hooks are listed, never run. `--no-hooks`; SessionEnd on `/new`, `/resume` and
  exit; a hook's `ask` always asks.
- Instruction files: `AGENTS.md` (or `CLAUDE.md`) from the working directory up to the repository root, and
  `~/.pure/AGENTS.md`, in a 32 KiB budget; edits reach the model at the next task; `/status` lists them;
  `--no-context-files`.
- Skills: `SKILL.md` directories from `.agents/skills` up to the repository root, `~/.pure/skills`,
  `~/.agents/skills` and `skills.paths`; the model loads them with the `skill` tool; `/skills`, `/skills reload`
  and `/skill:name`.
- Sub-agents: an `agent` tool with the built-in `explore` (read-only, in parallel) and `general`, and your own
  from `.agents/agents/*.md`; depth 1, 4 at once, under the same approvals and hooks.
- MCP servers from `~/.pure/mcp.json`, `--mcp-config` files and the repository's `.mcp.json` (started once
  approved, bound to a hash of the declaration; `--trust-project-mcp` for one run). Their tools reach the model
  through `tool_search` and `tool_call`. `/mcp` lists, approves and reconnects servers; `/status` counts them;
  `--no-mcp` turns them off.

### Changed

- A saved session records each retry and a failed task's error, with the time: a stalled stream or a lost
  connection can be found afterwards. `--json` and `--rpc` show `retry` (now with `time`) and a `failure`
  envelope before the error line. A resumed session does not draw them.
- Two prompts lose their coaching: the `explore` sub-agent's no longer says "Read and search; don't guess.",
  and the `/btw` prompt no longer tells the model to suggest asking in the main conversation (the TUI already
  says so when a side answer tries a tool).
- `packages/cli` renamed to `packages/code` (#70).
- Internal reorganisation into `cli/`, `config/`, `session/`, `commands/` and `modes/`, with an
  `AgentSession` that every mode drives; no change in behaviour (#77, #78, #82).

### Fixed

- With an MCP server of `exposure: "direct"`, declaring its tools rebuilt the agent and lost `--json-schema` (a
  text answer passed, and stdout was empty), notices queued before the first task (the headless notice, `/review`
  findings), and in `--rpc` the `ready` line left the tools out (#193). Switching model or effort lost the same
  notices.
- A request whose connection died before any response no longer leaves the session on "Sending" until
  interrupted: after 60 s (OpenAI) or 120 s it is sent again, and a line says so.
- MCP servers with `"exposure": "direct"` had their tools listed as deferred like any other: pure never
  declared them. Those connected by the first task are now declared to the model, as documented (#146).
- `/review` of a diff over 100 KB works in a subdirectory and in a linked worktree, two reviews no longer share
  a file, and nothing is left in `.git`: the reviewer pages through the diff with a `diff` tool held in memory,
  by column inside a line longer than a page, instead of reading `.git/pure-review.diff` (#170).
- `/review --base` includes untracked files, uncommitted review before the first commit reads working-tree
  edits, `git diff` separates revisions with `--`, and missing merge bases report a distinct error (#171).
- A skill whose `description:` starts on the next line, or goes on there, is read as a whole.
- Plain mode queues questions and approvals in order and dismisses pending prompts on EOF (#162).
- The tools now say what they skipped or cut, and their descriptions state their limits; the limits are
  listed in docs/permissions-and-security.md, and /compact's quoting and skill limits in docs/slash-commands.md.
- `--json` now reports the forked `sessionId` on `done` after a save conflict and omits it when saving fails.
- `SessionStart` hooks now add context after compaction even when the model or effort has changed.
- With `--swarm`, workers that are still busy near `--timeout`, or at `--max-turns`, are stopped before the lead's last turn,
  so that its answer says how far they came, or that one had not stopped in time. Before, they were stopped after it.
- After `-c` or `--resume`, `--rpc`'s `reset` starts a new saved session; it used to overwrite the one it cleared.
- `/view` saves only what was changed. It also wrote the other view settings, which ended the detection of the terminal's
  background.
- The `/view` picker now saves the background when it is the only setting changed.
- A cold provider connection no longer fails on a 10-second connect timeout (#43).
- The input hint no longer runs into an IME's composition (#71).
- Two processes continuing the same saved session no longer overwrite each other's turns: a save that
  finds the log changed on disk continues as a new session and says so (#113).
