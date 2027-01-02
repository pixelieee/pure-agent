# Using the TUI

`pure` with no task starts an interactive session. In a terminal it draws a full-screen input and a
status line (the TUI). This page walks through it. [Key bindings](keybindings.md) lists every key.

## The screen

```
  ...finished blocks, in the terminal's scrollback...

● Edit src/cli.ts  +3 −1  0.4s             <- live region: what is still moving
  ⎿ ...diff...

⠹ Running shell 4s · ↓ 312 tokens          <- phase row, while a task runs
────────────────────────────────────────
❯ type here                                <- input box
────────────────────────────────────────
? for shortcuts       ask · openai/gpt-6.3-astra · high · ctx 12% · 14.3k tok
```

- **Scrollback.** A block goes into the terminal's own scrollback once it is finished and is never
  redrawn. Scroll and select text with your terminal as usual.
- **Live region.** Text still streaming, thinking, and tool calls that have not finished.
- **Phase row.** While a task runs: a spinner, what pure is doing (`Sending`, `Thinking`, `Writing`,
  `Running <tool>`, `Waiting for approval`, `Waiting for your answer`, `Waiting for workers`, `Waiting for background commands`), the time since the task started, and output tokens so far. Under it is a
  row for each worker and each [background command](permissions-and-security.md#background-commands); that of a service stays when the task has ended.
- **Input box.** Between two plain rules. It grows to 10 rows, then scrolls.
- **Status line.** Left: a key hint (`? for shortcuts`, what a non-default permission mode does, or the
  busy keys while a task runs). Right: the
  permission mode, `provider/model`, the effort, the share of the context window in use, and the tokens
  used in the session. The context share is the size of the next request: what the last response reported
  plus what came since, `~` while it is an estimate. It turns yellow 20,000 tokens before the point where the
  conversation is compacted, and red past it; it drops after a compaction. Items drop from the right when the
  window is narrow.

## The start screen

pure prints a start screen once, into scrollback: a card with two panes of one width.

- **Left:** the wordmark, the version, the model and its effort, and the working directory (`~` for your home
  folder) with its git branch. A yellow line appears only when something needs attention: calls that run
  without asking, or missing credentials.
- **Right:** in a folder you have used fewer than five times, **Getting started** suggests how to begin;
  after that, **Shortcuts** lists the main keys. Under them, **Recent** lists this folder's latest sessions.

The endpoint and the default permissions are not on the card: `/status` shows them, and the status line
shows the mode. In a narrow window the card becomes one pane. [Configuration](configuration.md) lists the
flags and variables that change it.

## Writing a prompt

- **Enter** sends. **Shift+Enter** inserts a newline. A `\` at the end of the line
  followed by Enter also inserts a newline (the `\` is removed); this works in every terminal.
- **Up** and **Down** move between rows of a multi-line input, and past the first or last row walk the
  prompt history. History is kept in `~/.pure/history.jsonl`; the last 1000 entries are offered.
- **Paste.** A paste of more than 10 lines or 1000 characters shows as one chip, such as
  `[pasted 120 lines]`. The full text is sent. Smaller pastes are inserted as typed. Newlines in a paste
  never send the prompt.
- **Esc twice** on a non-empty input clears it. The cleared text goes into the history.

### Mention files with `@`

Type `@` and a part of a path. A menu lists matching files: inside a git work tree, every file git would
track (tracked and untracked, minus ignored files); elsewhere, a walk that skips `.git`, `node_modules`
and what the root `.gitignore` names. That walk ends after 10 seconds with the files it has by then, and
leaves out rules over 1,000 characters and those after 20,000 characters in all. Tab or Enter inserts the path
as `@path` (quoted when it contains spaces).

The mention is text. pure does not attach the file; the model reads it with its `read` tool.

### Shell mode with `!`

Type `!` on an empty input to switch to shell mode, then a command. pure sends the model the request
"Run this shell command and show me its output: <command>". The model runs it with its `shell` tool, so
the normal approval applies. Backspace on an empty shell-mode input leaves shell mode.

### Commands with `/`

Type `/` for the command menu. It narrows as you type. Tab completes, Enter runs, Esc closes. See
[Slash commands](slash-commands.md).

## The transcript

| Block | What it shows |
|---|---|
| Your prompt | On a shaded band |
| Assistant text | Rendered Markdown: headings, lists, code with syntax colours, tables |
| `∴ Thinking` | The model's thinking, where the provider streams it; the latest lines while it happens |
| Tool card | `●` coloured by state (a spinner while running), the action and its target, then the result under `⎿`: the first 3 lines of output, or 10 of a diff. Edits and writes show a diff with the file's real line numbers. Shell commands are coloured as bash or PowerShell |
| Turn footer | A rule with the task's duration and the number of files changed and commands run |

Longer output is collapsed with a `… 18 more lines · ctrl+o` row. **Ctrl+O** expands it: a full-screen view
of the session so far, with every folded tool output and thinking block in full. It opens at the latest
output and follows new output while a task runs. Up, Down, PgUp, PgDn, Home and End scroll it (the mouse wheel
too, in most terminals). **Ctrl+O** or **Esc** collapses it again, and the screen comes back as it was: the
view is drawn on the terminal's alternate screen, so the scrollback is never touched.

Thinking streams into the transcript in full by default. `/view` changes that (brief: its latest lines,
then one line; hide, or `PURE_THINKING=hide`: hidden while it happens; Ctrl+O shows it after), and whether
tool cards show their first lines or all of the output.

## Approvals

Before an edit, a write or a shell command, the prompt takes the input's place. A command is shown
with syntax colours; an edit or write is shown as a diff with the file's line numbers.
For an edit with `replace_all`, the diff includes every match in the file.

```
Run this command?
  $ git diff --stat

❯ 1. Yes
  2. Yes, always for 'git diff …' this session
  3. No, tell pure why

  y yes · a always · n no · ↑↓ move · esc deny
```

| Answer | Effect |
|---|---|
| `y`, `1` | Run this call |
| `a`, `2` | Run it, and stop asking for this kind of call for the rest of the session (below) |
| `n`, `3` | Deny, and type a reason for the model (Enter sends it; Esc denies without one) |
| Esc | Deny |

What "always" covers:

- **A shell command on the list below:** the same command with other arguments. `git diff --stat` allows
  `git diff ...`, `cat a.txt` allows `cat ...`, and `npm run build` allows that script.
- **A chain of commands** (`&&`, `||`, `;`, `|`, line breaks), in bash: each command in it.
  `git diff && echo "a" && cat b.txt && node --version` allows `git diff …, echo …, cat …, node --version`, and
  from then on any chain made only of those. The `…` marks the commands that may have other arguments.
- **Every other shell command:** only exactly as written.
- **An edit or write in `ask` mode:** switches the session to `accept-edits` mode.
- **Any other tool:** that tool, for the session. Those MCP calls of a swarm's worker that ask, ask each time.

The commands that "always" allows with other arguments:

| | Commands |
|---|---|
| With any option | `cat`, `echo`, `false`, `grep`, `head`, `ls`, `pwd`, `tail`, `true` |
| With the usual options that only change what they read and print | `cut`, `diff`, `find`, `rg`, `sed -n` with line numbers (`sed -n 1,40p`), `sort`, `tr`, `uniq`, `wc` |
| The same, for git | `git blame`, `describe`, `diff`, `grep`, `log`, `ls-files`, `ls-tree`, `rev-parse`, `shortlog`, `show`, `status` |
| With the usual options that choose what to check and how to report it, inside the project | `eslint`, `biome check`, `ci`, `format` and `lint`, `cargo build`, `check`, `clippy` and `test`, `tsc --noEmit` (without files) |
| The same, and test files by their names (`a.test.js`, `test-a.js`, `a.spec.ts`, what is in `test/`) | `npm test`, `pnpm test`, `yarn test`, `node --test` |
| The same, and test files (`test_a.py`, `a_test.py`) and folders | `pytest` |
| The same, and the project's own packages (`./...`, `./a`) | `go test`, `go vet` |
| One script, without arguments for it | `npm run <script>`, `pnpm run <script>`, `yarn run <script>` |

So these are allowed only as written, among others:

- all other programs and subcommands: `git add`, `git commit`, `git push`, `git clone`, `git config`, `npm install`,
  `npm exec`, `npx`, `uv run` (also `uv run pytest`), `poetry run`, `docker run`, `make`, `python`, `node` with a script
  (also a test command with a file that is not named as a test, a folder or a name filter; `pytest` takes folders),
  `tsc` without `--noEmit`, `rm`, `cp`, `curl`;
- a command of the list with another option (`git diff --output`, `sort -o`, `eslint --fix`), or with an option before the
  subcommand (`git -C dir status`);
- a git command, or one that runs the project's code, with a character such as `$`, `;`, `|`, `<`, a backslash or a
  parenthesis in an argument, also in quotes. So `git log --format='%h|%an'` or `--format='%C(red)%h'` asks again when
  it changes, and `--format='%h %an'` does not;
- a command that runs the project's code with a path outside the project, or with `{`, `[`, `%`, `^` or `!` in an argument;
- a whole command that pure cannot take apart with certainty: with a redirection (other than to `/dev/null`, or
  `2>&1`), `$`, backticks, a backslash outside quotes, parentheses, braces, a comment, `&`, `if` or `for`, or a
  variable set in front;
- a whole chain with a program that has no command on the list (`cd x && git diff`), or with a pipe into anything but
  the readers in the first two rows;
- in PowerShell, and in a shell other than bash, every command that chains, or has quotes, a redirection (`2>&1`) or
  another character than letters, digits, spaces and `. / \ : = + ~ * - _`. A git command, or one that runs the project's
  code, with a backslash in a path too: write `git diff packages/tui`. PowerShell's own commands (`Get-Content a.txt`) are
  not on the list.

What the rules do not limit:

- A rule allows all that its command does with other arguments: `cat` reads any file you can read, and `npm test` runs
  whatever the project's script says by then.
- The tests of a dependency are allowed too where a listed command can name them: `npm test node*/a/a.test.js`, `cargo test -p serde`,
  `go test ./vendor/...`, `pytest` with a folder of a virtual environment.
- Rules add up: everything you allowed may run in one chain, in any order.
- The list is written by hand, from the manuals of these programs. It goes by the name: another program of that name in
  your `PATH` is allowed as well.
- Programs also follow their own configuration: git's settings, for example, can make `git diff` start another program.

Other calls that wait and are covered run at once, those of sub-agents and workers too.

These rules last until you quit. They are not saved.

## Questions

When a choice is yours to make (an approach, a preference, a requirement the task leaves open), the model
can ask with its `ask_user` tool: up to four questions, each with two to four options. They take the input
box's place like an approval, also in plan mode:

```
 Database  ·  Extras
Which database?
❯ 1. Postgres (Recommended)
     Scales later.
  2. SQLite
  3. Type your own answer

  1-2 pick · ↑↓ move · ←→ question · esc dismiss
```

A digit or Enter answers and moves to the next question; the last answer sends them all. Typing goes to
the last row, an answer of your own. Where several options may be picked, they have boxes: digits and
Space tick them, Enter is done. ← and → go between questions, and a ✓ marks the answered ones. Esc
dismisses all the questions: the model is told to decide itself and not to ask again.

## Permission modes

The mode decides which calls ask first. Shift+Tab (or Alt+M) cycles through them. The status line shows
the mode; every mode but `ask` is drawn as a coloured pill.

| Mode | Reads | Edits and writes | Shell commands |
|---|---|---|---|
| `ask` | Run | Ask | Ask |
| `accept-edits` | Run | Run | Ask |
| `plan` | Run | Denied | Denied, but those that only read run on macOS and Linux |
| `auto` | Run | Run | Run |

In `plan` mode pure tells the model to investigate and propose a plan, and denies edits and commands
with the reason "plan mode: propose the change instead". On macOS and Linux, commands such as `ls`, `grep` and `find`
run, on files in the working directory. A tool of an MCP server can be let [ask there](mcp.md#fields) instead. See
[Permissions and security](permissions-and-security.md) for how the starting mode is chosen.

## While a task runs

You can keep typing. What Enter does depends on the key:

| Key | Effect |
|---|---|
| Enter | Send the message to the running task: the model gets it at the next step |
| Enter twice | Interrupt and send: the second Enter, on the empty input, stops the task and sends now what still waits |
| Ctrl+Enter | Queue: the message is sent when the agent has nothing left to do: as the next task, or in this one while it only waits for workers or background commands |
| Ctrl+B | While the task waits for a shell command: move the command to the [background](permissions-and-security.md#background-commands), and the model goes on |
| Esc | Stop the task; what you typed stays, and Enter then sends it as the next task |
| Up | On an empty input: take the last queued message back to edit |

The setting `enterWhileRunning` ([configuration](configuration.md)) swaps Enter and Ctrl+Enter. Messages that wait show above the input, as `goes to the task at its next step (enter stops it and sends now):` or `queued · once the agent is free (enter sends now · ↑ edits):`; after the second Enter, as `sending now · stopping the task:`. While the agent only waits for its [workers](subagents.md#swarm-mode) or for background commands, they go to it at once, also those that were queued, and show as `goes to the agent now:`. Up on an
empty input takes the last queued message back to edit. Several queued messages are sent together as one
task; a skill among them is a task of its own. A message for the task that it did not take before it stopped is sent with them.

When a tool keeps returning the same result for the same input, pure tells the model so after the 3rd, 5th,
8th and 12th time in a row (the transcript shows a dim line), and stops the task on the 13th. Calls that fail or
are refused count too; your next prompt starts the count over. The `repeatGuard` setting in
[Configuration](configuration.md) changes the numbers or turns it off.

Only `/help`, `/view`, `/status`, `/tools`, `/shells`, `/mcp`, `/skills`, `/hooks`, `/btw`, `/rename`, `/exit`, and `/swarm` without a task (or with `stop` or `tell`),
run while a task does.
The other commands, and Alt+E, say they wait for the task to finish.

## Pickers

`/model`, `/effort` (or Alt+E) and `/resume` open a picker in the input's place. Type to filter, Up and
Down to select, Enter to choose, Esc or Ctrl+C to close. In the model picker, Left and Right set the
effort for the chosen model, and you may type a model id that is not in the list.

## Leaving

Ctrl+C on an empty input, pressed twice within two seconds, quits. So do Ctrl+D on an empty input and
`/exit`. Ctrl+C with text in the input clears it; with a task running it interrupts the task.

On exit pure prints how to continue the conversation, for example `resume with: pure -c`. See
[Sessions](sessions.md).

## Plain mode

`pure --plain` (also used when `TERM=dumb`) runs the interactive session as plain lines: a `›` prompt,
no full-screen input, no status line. Slash commands work. In a terminal that can move the cursor, the
command menu still opens as you type `/`; otherwise Tab completes and a second Tab lists the matches.
Approvals are a line:

```
  Allow? [y/N/a=always]
```

`a` allows every call of that permission (all writes, or all commands) for the rest of the session.
Questions are asked one at a time: a number picks an option, `1,3` picks several where that is allowed, any
other text is your own answer, an empty line skips the question, and Ctrl+D dismisses them all.
Ctrl+C interrupts a task, and at the prompt quits.

## One task

`pure "task"` prints the same events as plain text and exits. In a terminal, approvals and questions are
asked on a line as in plain mode. Without one, nobody can answer: the model doesn't get `ask_user`, and the
task starts with a notice to pick the reasonable option and say which. See
[Quickstart](quickstart.md#one-task-from-the-shell) for exit codes and `--allow`, and
[JSON and RPC](json-and-rpc.md) for machine-readable output.
