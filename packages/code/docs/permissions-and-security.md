# Permissions and security

pure runs a model's tool calls on your machine, as you. This page explains what asks first, what is
confined, and what is not. To report a vulnerability, see [SECURITY.md](../../../SECURITY.md).

## Tools and permissions

Every tool has a permission level.

| Permission | Tools | Asks first |
|---|---|---|
| `read` | `read`, `ls`, `glob`, `grep` | Never. Several reads in one turn run in parallel |
| `write` | `write`, `edit` | Depends on the mode (below) |
| `exec` | `shell` | Depends on the mode (below) |

The default tool set is `read`, `write`, `edit` and `shell`. `--tools` changes it: `--tools read,ls,glob,grep`
gives a read-only agent, `--tools none` an agent with no tools.

## How a call is decided

For each `write` or `exec` call, in this order:

1. **`--allow` and `--yes`.** `--allow write` runs edits and writes without asking, `--allow exec` runs
   commands, `--allow all` or `--yes` both. `--yolo` is `--allow all` plus protected paths (below). This is
   checked first, in every mode.
2. **The front end:**

| Front end | Decision |
|---|---|
| TUI | The permission mode and the session's "always" rules decide; otherwise the approval prompt asks |
| `--plain`, or `pure "task"` in a terminal | `Allow? [y/N/a=always]`; `a` allows every call of that permission for the session |
| `pure "task"` without a terminal, `--json` | Denied |
| `--rpc` | The permission mode the client has set (`ask` to begin with) and its ["always" answers](json-and-rpc.md#approvals) decide, by the TUI's rules; where they ask, an `approval_request` event, which the client answers. After the client closes stdin, pending requests are denied, and a later request is denied and stops the task |

A denial goes back to the model as the tool's result, with your reason if you gave one, so the model can
change course.

### Protected paths

A write or edit to one of these always asks, even in `accept-edits` and `auto` mode and with `--allow write`
or `--yes`: files there can run code, or configure git, pure or another tool, the next time it starts.

- `.git` (the directory, or the file a worktree has)
- pure's own: `.pure`, `.agents`, `.mcp.json`, and `PURE_HOME` when it is inside the working directory
- the [memory](memory.md) files, `memory.md` and `projects/` in `PURE_HOME`, also when pure runs in a folder of `PURE_HOME`
- other agents': `.claude`, `.codex`, `.gemini`
- editors': `.vscode`, `.idea`
- git hook managers: `.husky`, `.pre-commit-config.yaml`, `lefthook.yml` (and `.yaml`, and with a leading dot)
- `.envrc`

A name counts at any depth (`sub/.git/config` too), in any letter case, and through a symlink. The prompt
shows why it asks and has only Yes and No: there is no "always" for these. In plan mode the write is denied as
usual. Without a terminal or with `--json`, it is denied, and the model is told not to try another way.
`--rpc` sends an `approval_request` with the reason.

`--allow protected` writes them like other files for one run, and so does `--yolo`; `--allow all` and `--yes`
don't include it. In
`~/.pure/config.json`, `"protectedPaths": ["Makefile"]` adds names. A project's `.pure/config.json` can't
change the list.

Shell commands are not checked: a command allowed to run can write anywhere in the working directory. Keep
`--allow exec`, `--yes` and `auto` mode for work you trust.

## Permission modes

The TUI has four modes, and a fifth after `--yolo`. Shift+Tab or Alt+M cycles them during a session. An `--rpc` client
sets one of the first four with [`set`](json-and-rpc.md#requests).

| Mode | Edits and writes | Shell commands |
|---|---|---|
| `ask` | Ask | Ask |
| `accept-edits` | Run | Ask |
| `plan` | Denied | Denied, but those that only read run on macOS and Linux |
| `auto` | Run | Run |
| `yolo` | Run, protected paths too | Run |

In `plan` mode pure adds a note to each prompt asking the model to investigate and propose a plan, and
denies edits and commands with the reason "plan mode: propose the change instead". `--allow` still
applies in plan mode, because it is checked first. Tools of an MCP server are denied too, except those that you name in its
[`askInPlan`](mcp.md#fields): they ask each time.

A command runs in `plan` mode when pure can tell that it only reads files in the working directory:

- It runs in bash on macOS or Linux. On Windows, and in other shells, `plan` denies every command.
- Each command in it is `cat`, `cut`, `echo`, `find`, `grep`, `head`, `ls`, `pwd`, `rg`, `sed -n` with line numbers, `sort`,
  `tail`, `tr`, `uniq` or `wc`, with options from a short list. An option that writes, runs a program, reads its arguments from
  a file, follows links (`grep -r`, `ls -L`) or never ends (`tail -f`) is not on it. They may be chained and piped into each
  other, and `2>/dev/null` and `2>&1` are fine. `git` is not among them: a repository's configuration can name programs for it.
- Each path in it stays in the working directory, and so do the links on it. A pattern counts as every file in its folder,
  and may stand only in the last part of a path (`src/*.ts`).
- There is no variable, subshell or other redirection in it.
- No hook asks about it. When a `PreToolUse` hook has a `matcher` for `read`, `grep`, `glob` or `ls` but not for `shell`, `plan`
  denies every command: the hook would not see what a command reads. A regular expression as the `matcher` of a project's hook
  counts as one for `read`, except `.*`: pure does not run it here. Hooks that are off, and those of
  Claude Code's settings, do not count. One that you change or remove during a task counts until the task is over.
- It is not a [swarm](subagents.md#swarm-mode) worker's: its commands are denied.
- Its programs are not the project's own: a `rg` in a folder of the repository that is on `PATH`, or in a `node_modules/.bin`
  above the working directory, as under `npm run`, is denied. With a relative entry in `PATH`, such as `.`, every command is.
- With `RIPGREP_CONFIG_PATH` or `GREP_OPTIONS` set, `rg` and `grep` are denied: they add options of their own.

The TUI's starting mode is:

1. `yolo` with `--yolo`;
2. `auto` with `--yes`, or with `--allow` covering both `write` and `exec`;
3. `accept-edits` with `--allow write`;
4. else the `mode` setting: yours, or the project's when that one is stricter;
5. else `ask`.

`yolo` is in the Shift+Tab cycle only when pure started with `--yolo`, and a settings file can't choose it.
Leaving it puts protected paths back. It is how other agents' "skip all approvals" modes behave (Claude Code's
`bypassPermissions`, Codex's and Gemini CLI's yolo): use it in a container or a checkout you can throw away.

"Yes, always" in the approval prompt adds a rule for the rest of the session: a command such as `git diff` with other
arguments, all edits (by switching to `accept-edits`), or one tool. Only the commands of a
[short list](usage.md#approvals), with their usual options, are allowed with other arguments; every other command
is allowed only exactly as written. A bash command that chains others gets a rule for each of them, if pure understands all
of it. Calls that already wait and are covered run too, those of sub-agents and workers included. No rule covers the
MCP calls of a swarm's worker: those that ask, ask each time. The rules save questions; they are no sandbox: see
[what they do not limit](usage.md#approvals). An `--rpc` client can give the same answer with [`"always": true`](json-and-rpc.md#approvals).

When an `--rpc` client sets another mode, the calls that wait for an answer are decided again by that mode. In the TUI
the mode cannot change while a call waits: every key goes to the approval prompt until it is answered.

### Settings from a repository

`.pure/config.json` in the working directory is read like your own settings, and it comes with the
repository. It can only make `mode` stricter than yours, in the order `plan`, `ask`, `accept-edits`, `auto`; another value
is ignored, with a warning when pure starts. An `--rpc` client learns from
[`settings`](json-and-rpc.md#requests) whether the mode is yours or the repository's.
Its `skills.paths` can only name directories of the repository. A project file cannot set
`providers`, `protectedPaths`, `shell`, `swarm`, `agents`, `memory`, `--allow`, `--pass-env` or keys, and its
[agent files](subagents.md#agents) no model. Its hooks run only after you approve them; see [Hooks](hooks.md).

## What is confined

**File tools are confined to the working directory** (`-C`, else the current directory):

- A path outside it is refused, whether relative (`../x`) or absolute.
- Symlinks and Windows junctions are followed and checked: a link inside the directory that points
  outside is refused, and so is writing through a dangling link to a target outside. Directory walks
  (`ls`, `glob`, `grep`) do not descend into links.
- FIFOs, sockets and devices are not read.

**Shell commands are not confined.** They run as you, in bash (on Windows Git Bash, or Windows PowerShell
where there is no bash; see [Windows](windows-and-terminals.md#shell-commands)), starting in the working directory. A command can read and write anywhere you can,
use the network, and start other programs. The approval prompt is the control: read each command before
you allow it, and be careful with `--allow exec`, `--yes` and `auto` mode.

**pure is not a sandbox.** For untrusted tasks or code, run it inside a container or a virtual machine that
holds only what the task needs. The Pure Agent Core SDK lets an embedder supply its own executor; the
benchmark runner uses one that runs every tool inside Docker.

## Commands and limits

- A call waits 120 seconds for its shell command, unless the model asks for longer (up to 3600). In an interactive session and with
  `--rpc`, a command that has not ended by then goes on in the [background](#background-commands). In a one-shot run, a sub-agent and a
  swarm's worker it times out.
- On a timeout, Esc or Ctrl+C, pure stops the command and every process it started (the whole process
  tree). Commands still running when pure exits are stopped too.
- On Windows, a program whose launcher has already ended is found when the command runs in Git Bash, as with `npm run`, but
  not in PowerShell.
- A process that a command leaves in the background (`server &`) is not stopped once the command has ended: not by Esc, and
  not when pure exits. The command returns when its output has been quiet for 1.5 seconds, and at the latest 10 seconds
  after it has ended, or at its timeout; what the process prints later is dropped. When you stop the command before that, and
  when pure exits, its output is closed, and most programs end at the next line they print. Send the output to a file (`server > server.log 2>&1 &`) for one that is to stay, and end
  it yourself.
- Commands do not get a terminal and their stdin is empty, so a command that reads input gets end of file
  instead of waiting.
- A task has no limit of model turns or time unless you set one: `--max-turns <n>`, `--timeout <duration>`. Set one for a task
  that nobody watches, such as one in a script. By itself pure ends only a task that makes the same call 13 times in a row with the same result;
  two calls that take turns get past that.

### Background commands

In an interactive session and with `--rpc`, a shell command can go on while the agent does something else: when the model starts it so,
or when it takes longer than its call waits. It needs the same approval as any other command, before it starts. The question says when it
runs in the background or goes on after the task; a command that you have allowed for the session may run in any of these ways.

- The task stays open until they have ended, and the model is told of each end. A service, a command that the model says does not end by
  itself, such as a development server, goes on after the task. Its start takes until it has printed something and then nothing for 1.5 seconds,
  10 seconds at most, and the model gets that output.
- When you write to the running task, a command that it waits for goes to the background after 3 seconds, so that the model reads your
  message soon.
- Ctrl+B sends a command that the task waits for to the background at once. The keys under the input name it once the command has run for 3
  seconds. In the last turn that `--max-turns` allows, the command is stopped a moment later, with the task.
- `/shells` lists them, and `/shells stop <id>` stops one. Esc or Ctrl+C stops the task and all of them, services too. Enter
  twice, which stops the task for your message, leaves them running. They also stop at the end of the
  conversation (`/new`, `/resume`) or of pure.
- One that is no service is stopped after an hour, or the shorter time that the model gives it. Once a client of `--rpc` has closed its input,
  each has two minutes left, and one that starts later has two minutes as well.
- When a command goes to the background although the model did not ask for it, as its time is up, you have written to the task or you have pressed Ctrl+B, the later calls of the same turn that
  change files, run commands or write to a worker do not run: they were written for after it. The model is told so. You may have been asked about
  them before, and are asked again when the model makes such a call once more.
- When pure is killed, or the computer loses power, nobody stops them: one may still be running. You and the model are told which, with the
  first task after you open the conversation again. End such a process yourself.
- All that one prints goes to a file in `~/.pure/command-output/<session>/` (`file-…` for a conversation in a `--session` file), which only you can read on macOS and Linux. It is removed after 7 days,
  or at the end of pure when the conversation is not saved.

Tool results have size limits. Each tool's description states them, and a result that hits one says so, so
the model is never handed a cut or partial result as if it were whole:

| Tool | Limit | What the model sees |
|---|---|---|
| `shell` | stdout 20,000 and stderr 10,000 characters | The start and end, and `... [N characters omitted] ...` between them |
| `read`, `ls` | 30,000 characters (`read` also 2,000 lines unless the model asks for more) | The same marker; for lines, how many more there are |
| `grep` | 200 matches; lines cut at 300 characters (ending in `…`) | A last line such as `[skipped 2 binary files; 1 line cut at 300 characters; stopped at 200 matches]` |
| `glob` | 500 paths | A last line such as `[stopped at 500 files]` |
| A glob for `glob` or `grep` | 2,000 characters | An error that says so; nothing is searched |

`grep` skips binary files and files over 1,000,000 characters. `glob` and `grep` do not enter `.git`,
`node_modules`, `dist`, `build`, `out`, `.next`, `__pycache__`, `.venv`, `venv`, `target`, `.idea` or
`.vscode` (their descriptions say so). Their last line also counts directories they could not list and
links they did not follow because they lead outside the working directory.

## Secrets in the environment

Shell commands inherit your environment minus variables that look like credentials, so a command that
prints its environment does not put your keys into the conversation (and from there into the provider's
logs and the session file).

Removed, matched without regard to case:

| Rule | Examples |
|---|---|
| Name is, or ends in `_` plus: `API_KEY`, `APIKEY`, `TOKEN`, `AUTHTOKEN`, `SECRET`, `SECRET_KEY`, `ACCESS_KEY`, `PRIVATE_KEY`, `PAT`, `CREDENTIALS`, `CONNECTION_STRING` | `OPENAI_API_KEY`, `DEEPSEEK_API_KEY`, `GITHUB_TOKEN`, `NPM_TOKEN`, `AWS_SECRET_ACCESS_KEY`, `GITHUB_PAT` |
| Ends in `__AUTH` | `NPM_CONFIG__AUTH` |
| Ends in `PASSWORD` | `DB_PASSWORD`, `PGPASSWORD` |
| Starts with `ANTHROPIC_` or `OPENAI_` | `ANTHROPIC_BASE_URL`, `OPENAI_BASE_URL` |

Kept: everything else, for example `MAX_TOKENS`, `TOKENIZERS_PARALLELISM` and
`GOOGLE_APPLICATION_CREDENTIALS` (a file path; the key file itself stays readable).

To let commands see some of them, name them:

```sh
pure --pass-env GH_TOKEN,NPM_TOKEN
pure --pass-env GH_TOKEN --pass-env NPM_TOKEN
PURE_PASS_ENV=GH_TOKEN pure
```

Names must be valid variable names. Only you can pass secrets through, on the command line or in your
environment; a project's settings file cannot.

This prevents accidental leaks. It is not a boundary: a command that goes looking can still find the
values, for example on Linux in `/proc/$PPID/environ`, or in files such as `~/.pure/credentials.json`
and your shell profile.

## Keys and logs

- pure reads keys from the environment. It writes a key to disk only if you choose to save it, in the
  first-run setup or in `/provider` (`~/.pure/credentials.json`, mode 0600). On Windows the file has the rights of its
  folder, also after a save when you gave the file others: with `PURE_HOME` outside your user profile, set them on the folder. `credentials.json` is read only for
  `*_API_KEY` and `*_BASE_URL` variables, and never over ones already set. A key typed in `/provider` is
  hidden and kept out of the prompt history, the transcript and the session log.
- When an endpoint quotes the key it was sent in its error text, pure shows and saves `[API key]` in its place: for the
  whole key, its first and last characters around a mask (`sk-abc***wxyz`), and any 12 or more of its characters in a
  row. A few characters without a mask ("ends in wxyz") stay. A key under 8 characters is replaced only where it stands
  alone; for a placeholder such as `ollama`, that is also the ordinary word. The values of `ANTHROPIC_CUSTOM_HEADERS`, those
  of 8 characters or more, are `[header value]` in an error of Anthropic's.
- A saved endpoint and its key (`OPENAI_BASE_URL` and `OPENAI_API_KEY`, say) are used together or not at all. If
  the environment sets either of them to something else, or sets the provider's `*_AUTH_TOKEN`, pure uses neither saved
  value and says so on stderr (unless the environment sets both an endpoint and a key or token), so a
  key is never sent to an endpoint it was not saved with. A key saved without an endpoint goes to the default one,
  or to the one your environment sets.
- An endpoint saved without its key is not used. An earlier version saved it so when the key came from the environment.
  If the environment still sets a key or token for that provider (`openai` or `anthropic`) but no endpoint, pure can't
  tell which endpoint it is for, and does not start (exit code 2). If the key is for the saved endpoint, set
  `OPENAI_BASE_URL` or `ANTHROPIC_BASE_URL` in the environment too; if it is for anything else, such as the provider's
  own API, remove that variable from `credentials.json`. pure stops whichever provider it would use.
- When `credentials.json` is there but can't be read or is not valid JSON, pure uses no saved key, says so on
  stderr, and saves nothing until you fix or move the file. The message names the file, never what is in it.
- The start screen and `/status` never print a key or the value of `OPENAI_BASE_URL` or a custom provider's URL;
  `/status` prints the variable's name. `ANTHROPIC_BASE_URL` is shown without user info, query or fragment.
- Session logs hold the whole conversation, including file contents and command output the model saw.
  They are readable only by you, but they are plain text: treat them like the project itself.

## Terminal output

Text from the model and from tools is shown with control characters made visible (`^[`, `‮`).
Output cannot move the cursor, change the window title, write the clipboard (OSC 52), reorder text with
bidirectional overrides, or draw a fake approval prompt.
