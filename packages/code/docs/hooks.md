# Hooks

Hooks run your commands at fixed points of a session. They can refuse a prompt or a tool call, rewrite a
call's input, ask you before a call runs, keep a task going, or give the model context. They cannot approve
anything: a hook only ever tightens what [permissions](permissions-and-security.md) allow.

The format is Claude Code's. A script written for it may need one change: the tools and the fields of `tool_input` have
[pure's names](#input-and-answers), such as `path` for `file_path`.

## Where hooks come from

| File | Runs |
|---|---|
| `~/.pure/config.json` | Yes |
| `.pure/config.json` in the project | Only after you approve it with `/hooks approve`, or with `--trust-hooks` for one run |
| `.claude/settings.json` in the project | Never. `/hooks` lists them so you can copy the ones you want |

An approval belongs to one hook in one project, and it is bound to a hash of the hook, of the shell that it runs in, and of
the files that its command names inside the repository. If one of these changes, it waits for approval again. `/hooks`
lists the files. pure finds them in the text of the command, so later changes to anything else that the hook runs are not
noticed: a script that a listed one starts, what `npm test` runs, a name that the shell completes (`*.sh`, `{a,b}.sh`), the
scripts that `find` runs in a folder, a file outside the repository, also when a link in it leads there. A project's
hook with a command of more than 10,000 characters, or one that names too much to check, is ignored with a warning.
Approvals are kept in `~/.pure/hook-approvals.json`. When project hooks wait, pure says so when it starts.

`--no-hooks` runs no hooks at all. Hooks also never run inside a pure started by a hook (`PURE_HOOK_DEPTH`).

## Format

```json
{
  "hooks": {
    "PreToolUse": [
      { "matcher": "Bash", "hooks": [{ "type": "command", "command": "\"$CLAUDE_PROJECT_DIR\"/.claude/hooks/guard.sh" }] }
    ],
    "PostToolUse": [
      { "matcher": "Edit|Write", "hooks": [{ "type": "command", "command": ["npx", "prettier", "--check", "."], "timeout": 30 }] }
    ],
    "Stop": [
      { "hooks": [{ "type": "command", "command": "npm test --silent", "onFailure": "block" }] }
    ]
  }
}
```

| Field | Meaning |
|---|---|
| `matcher` | Which calls: a tool name, `a\|b`, or a regular expression matched against the whole name. Claude Code's names (`Bash`, `Read`, `Edit`, `MultiEdit`, `Write`, `Glob`, `Grep`, `LS`) are read as pure's (`shell`, `read`, `edit`, `write`, `glob`, `grep`, `ls`) when the matcher is a name or a list; a regular expression is used as written, and one that names Claude Code's tool without pure's is reported at the start (not one with `(?!`, which leaves tools out). For `SessionStart` it matches `startup`, `resume` or `compact` (after a compaction); for `PreCompact` and `PostCompact`, `manual` or `auto`; for `SessionEnd`, the reason |
| `type` | `command`. Other types are reported and skipped |
| `command` | A string runs in a shell: `sh`, on Windows the bash that the [`shell` tool](windows-and-terminals.md#shell-commands) finds, and PowerShell where there is none. A list runs the program directly: a path, or a name on PATH |
| `shell` | `sh`, `bash`, `powershell` or `cmd`, for a string command. On Windows `sh` and `bash` are the same bash, and the hook fails where there is none. The `shell` setting has no part in this. See [below](#on-windows) |
| `timeout` | Seconds, 1 to 600. Default 60 |
| `onFailure` | `continue` (default) ignores a hook that fails; `block` treats a failure as a refusal |
| `name` | Shown when the hook fails or refuses |
| `enabled` | `false` turns the hook off; `/hooks` still lists it |

Commands run in the project directory with `PURE_PROJECT_DIR` and `CLAUDE_PROJECT_DIR` set to it. Programs are looked up on
PATH only, also by `cmd` and in npm scripts on Windows: write `./tool` (`.\tool` in `cmd`) for one in the project directory.

A hook that runs on the Node inside an Electron app has to set `ELECTRON_RUN_AS_NODE=1` itself: pure keeps that variable to itself.
Without it the program starts as an app that never ends, so the hook runs into its time limit, which is a failure and no refusal.

### On Windows

A string command without `shell` runs in Git Bash where there is one; `/hooks` shows the shell. A command written for
PowerShell needs `"shell": "powershell"`, and one written for cmd `"shell": "cmd"`, or these changes:

| Written for PowerShell or cmd | In bash |
|---|---|
| `node C:\hooks\guard.js`, `node hooks\guard.js` | Quotes or `/`: `node "C:\hooks\guard.js"`, `node hooks/guard.js` |
| `node $env:CLAUDE_PROJECT_DIR/guard.js` | `node "$CLAUDE_PROJECT_DIR/guard.js"` |
| `$input \| node guard.js` | `node guard.js`: a program reads the hook's input by itself |
| `cmd /c "hooks\guard.bat"` | `cmd //c "hooks\guard.bat"`: Git Bash makes a path of `/c`, as of such a switch of any program for Windows |
| `& "C:\hooks\guard.ps1"` | `powershell -File "C:\hooks\guard.ps1"` |
| `$out = node guard.js; exit $LASTEXITCODE` | `out=$(node guard.js); exit $?` |
| `Get-Content rules.json \| node guard.js`, also with `gc`, `type` or `cat -Raw` | `cat rules.json \| node guard.js` |
| `'some text' \| node guard.js` | `echo 'some text' \| node guard.js` |
| `node guard.js *.env` | `node guard.js "*.env"`: bash puts the names of the files there |

In such a command, one without `shell`, two things fail the hook that bash alone would pass over, so that a command for PowerShell
does not pass as an empty one. The message has the name:

- A variable without a value (`set -u`), also when only a part of a pipe or a `$(...)` ended there. Write `${NAME:-}` for one that
  may be empty, such as `[ -n "${CI:-}" ]`. `$USER` is one on Windows: use `$USERNAME`.
- A command that bash does not find by its name, also when the hook ends with 0. A command with `||` anywhere, as in
  `jq . x.json || true`, and one that is called by a path fail only by the exit code.

What the hook refused before that holds; a question, a changed input or `continue: false` does only when it ended with 0. A hook that writes more than
1 MB to stderr fails too, as what bash said is not kept then. `"shell": "bash"` goes on in all these cases: a hook
that names its shell runs without this and without the check at the start. Files that the command sources (`. ./lib.sh`) are held
to the first too; scripts and programs that it starts are not. A failure that ends only a part of a pipe or a `$(...)` is not seen
inside a sourced file, or when the command throws the error output of that part away (`2>/dev/null`).

With `"shell": "powershell"` a program's exit code 2 becomes 1 and refuses nothing. End the command with `; exit $LASTEXITCODE`:
`node hooks\guard.js; exit $LASTEXITCODE`.

A command with one of the first four, with a command of PowerShell by its full name, with one of its usual parameters behind a name
that bash has too (`cat -Raw`, `ls -Recurse`, `sort -Unique`), or with `type FILE |` is reported at the start and fails instead
of running, also inside `$(...)`; one that bash cannot read, or that misses something, fails when it is run. This finds the usual
forms, not every one: a hook that was written for PowerShell should name it.
None of them refuses anything by that, unless `onFailure` is `block`. Commands in quotes for another shell, as in `sh -c '...'`
and `eval '...'`, are not checked at the start: use `/` in their paths.

## Events

| Event | When | What the command can do |
|---|---|---|
| `SessionStart` | Before the first task of a conversation | Print context for the model |
| `UserPromptSubmit` | Before your prompt reaches the model, also one you send into a running task. Not for `/btw`, nor for the answer at once of an [`aside`](json-and-rpc.md) | Refuse it (exit 2): the task stops and nothing is sent, or a running task goes on without the message. Print context |
| `PreToolUse` | Before a tool call is approved and run, for every tool, reading ones too | Refuse it, rewrite its input, ask you first, add context |
| `PostToolUse` | After a call succeeded. Of a [background command](permissions-and-security.md#background-commands) that is when its call is answered, with what it printed by then; what it prints later comes with `shell_output`, a tool of its own for a matcher, and in the notice of its end, for which no hook runs | Add context (exit 2 sends stderr to the model) |
| `PostToolUseFailure` | After a call failed, or was not run: `refused` says why (`invalid` input, `unknown` tool, input `cut` off, refused by a `hook`, `denied`). Not for a call that was held back because [a command went to the background](permissions-and-security.md#background-commands): only `PreToolUse` has run for it | The same |
| `Stop` | When the model finishes | Keep it going (exit 2, or `decision: "block"`), at most 8 times in a row |
| `PreCompact` | Before a compaction (`/compact`, or a request that no longer fits) | Refuse it (exit 2). Print instructions for the summary (plain text or `additionalContext`, at most 10,000 characters from all `PreCompact` hooks together; past that they are cut, with a line saying so) |
| `PostCompact` | After a compaction | Observe only: `compact_summary` is the summary |
| `SubagentStop` | When a sub-agent finishes | The same, for the sub-agent |
| `SessionEnd` | On `/new`, `/resume` and when pure exits | Clean up; all of them together get 1.5 seconds |

## Input and answers

A command reads one JSON object on stdin: `hook_event_name`, `cwd`, `session_id`, `transcript_path`,
`agent_id` (`agent`, or a sub-agent's path), and by event `prompt` (with `steer`: `true` for a message sent into a running task), `tool_name`, `tool_input`,
`tool_use_id`, `tool_response` or `error` (and `refused`), `stop_hook_active`, `last_assistant_message`, `source`, `reason`,
`trigger` and `custom_instructions` (`PreCompact`), `compact_summary` (`PostCompact`).
`tool_use_id` may stand in a file's name; for a call of a sub-agent it is like `#2#call_1_0`.
Tool names and input keys are pure's: `shell` with `command` (and optionally `description`, the model's words on what it is for), `edit` with `path` and `edits` (each with `old_text`, `new_text`
and optionally `replace_all`).

It answers with its exit code and output:

| Answer | Meaning |
|---|---|
| Exit 0, no output | No opinion |
| Exit 0, plain text | Context, for `UserPromptSubmit` and `SessionStart`; instructions for the summary, for `PreCompact` |
| Exit 2 | Refuse, with stderr as the reason |
| Any other exit, a timeout, or output that starts with `{` but is not JSON | The hook failed: shown, then ignored unless `onFailure` is `block` |
| Exit 0, JSON | `hookSpecificOutput.permissionDecision`: `deny` refuses, `ask` asks you, `allow` is no opinion. `permissionDecisionReason`, `updatedInput` (a new tool input, checked again), `additionalContext`, `decision: "block"` with `reason`, `continue: false` with `stopReason` (on a tool event it ends the task once the current calls have their results, without refusing a call; before the prompt it refuses it) |

What a hook adds for the model arrives as a `<notice source="hook">` block in the next message, at most
10,000 characters (past that it is cut, with a line saying so). What a hook did (refused, asked, rewrote,
added context, failed) is saved in the session log; a failed or refusing hook is also shown in the transcript.

When several hooks match, the ones that can refuse (`UserPromptSubmit`, `PreToolUse`, `Stop`, `PreCompact`) run one at a
time in the order of the files and the lists, each on the input as rewritten so far; the first refusal
ends the chain. The others run at the same time.

Once you interrupt a task, no hook starts any more, except `SessionEnd` when the session ends. So a `PostToolUse`
formatter does not run for a call that was still going when you interrupted. A hook that is already running is stopped,
with the programs it started. When that leaves `SessionStart` without any context, its hooks run again with your next
prompt.

In a [swarm](subagents.md#swarm-mode), a `UserPromptSubmit` hook runs for your message to a worker when the worker takes it. When the
worker ends or is stopped before that, its report quotes the message to the lead, and no hook has run for it.

## /hooks

`/hooks` lists every hook with its file, whether it runs, waits for approval, or is only listed, and all of its fields: the
whole command, with characters that show nothing written out (`\u200b`), and for a project's hook the files that its
approval covers, or that there are none.
`/hooks approve` approves the project's waiting hooks that `/hooks` listed. If one was not listed yet, or a script has
changed since, it lists them and approves none; if `.pure/config.json` has changed since pure read it, it approves none. A client of [`--rpc`](json-and-rpc.md#requests) does both with
`hooks` and `approve_hooks`, and takes an approval back with `revoke_hooks`. It changes your
own with `save_hook`, `remove_hook` and `enable_hook`.

The workers of a [swarm](subagents.md#swarm-mode) run the project's hooks that run in the session when the worker starts. With `--trust-hooks`, one whose
script or settings change after that does not run in that worker, nor does one that has too much to check.
