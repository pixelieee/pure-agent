# Sessions

pure saves every interactive conversation, so you can quit and continue later.

## What is saved

| Mode | Saved |
|---|---|
| `pure` (TUI or `--plain`) | Yes, under `~/.pure/sessions/` |
| `pure "task"`, `pure --json "task"` | Yes, as a new session (or the one `-c`/`--resume` continues). `--json` gives its id as `sessionId` on `done` |
| `pure --rpc --save` | Yes, as in the TUI |
| `pure --rpc` | Only with `--session <file>`, `-c` or `--resume`, or after an [`open`](json-and-rpc.md#requests) |
| Any mode with `--session <file>` | Yes, to that file |
| Any mode with `--no-session` | No. With `-c` or `--resume` it continues that session without saving over it |

A conversation is saved when a task starts, after each step of it (once every tool call the model made has its
result), and when it ends, also with an error or an interrupt. A step with a command, an edit, a sub-agent or another
call that may change something (also one that needs no approval, such as a tool of an MCP server with `autoApprove: "all"` or a
message to a swarm's worker) is also saved once all its calls are approved, before that call starts, and at each
result. An interrupt during the save still stops the call.

If pure is killed or its terminal is closed during a task, `pure -c` goes on from there. A call that was running
then stands in the conversation as failed: the model is told that it may have run in full, in part or not at all, so
that it checks before it makes the call again. When pure ends while a call waits for your approval, nothing of the step
has run, and it is left out. A session with no tasks is not written.

When a save fails during a task, as on a full disk, the task goes on and pure tries again at each step. When two in a row
have failed, it tells you, once in a task: in the transcript, on stderr with `pure "task"`, and as a [`not_saved` line](json-and-rpc.md#events) in `--json` and
`--rpc`.

## Continuing

```sh
pure -c                          # the latest session of this directory
pure --resume 3fa91c07           # a session by id
pure --resume 3fa                # by a unique id prefix
pure --resume 2                  # by its number in /resume
pure -c "now add tests"          # continue, run one task, exit
```

Inside a session, `/resume` lists this directory's sessions and continues one; see
[Slash commands](slash-commands.md#resume). The TUI draws the last 10 tasks of a resumed conversation,
then a `── resumed ──` rule.

Sessions belong to a directory: `-c` and `/resume` only see sessions started in the same working
directory. On exit pure prints the command that continues the conversation:

```
resume with: pure -c
resume with: pure --resume 3fa91c07
```

`/new` (or `/clear`) starts a new session. The old one stays on disk.

## The same session in two windows

Two pure processes can continue the same session, for example `pure --resume 3fa91c07` in two terminals.
pure never overwrites turns another process saved. Before each save it checks that the log on disk is
still the one it loaded or last wrote. If another process saved the session in the meantime, pure leaves
that log alone and saves this conversation as a new session with a new id. It says so once, as a note in
the TUI and on stderr in the other modes:

```
pure: session 3fa91c07 was changed by another pure; this conversation continues as session 9b2c4e11
```

From then on this process saves to the new session, and an interactive session's `resume with:` line on
exit names it. The conversations of its swarm's workers are copied to the new session. One
that is at work is copied again when it ends: when pure is killed before that, the new session has it as it was at the
first copy. A worker started after the other window saved stays in the old session too. Each window keeps
its own turns, one session each; pure does not merge them. To go on from what the other window saved, resume the
session again, also in the window where it is open.

## Where sessions live

```
~/.pure/sessions/<project>/<id>.jsonl         the conversation log
~/.pure/sessions/<project>/<id>.meta.json     a small summary for /resume
~/.pure/sessions/<project>/<id>.swarm/        the conversations of its swarm's workers
```

- `~/.pure` is `%USERPROFILE%\.pure` on Windows; `PURE_HOME` replaces it.
- A summary counts only for the session that its file is named after; one with another `id` in it is left out of the list.
- `<project>` is the working directory's base name plus the first 8 hex digits of a SHA-256 of its full
  path, for example `my-app-1a2b3c4d`. On Windows the path is lower-cased first.
- `<id>` is 8 random hex digits, for example `3fa91c07`.
- The files are readable only by you (mode 0600, in directories with mode 0700, on Linux and macOS).
- When the log on disk still matches what pure last read or wrote and only new events were added, pure appends them to
  the log and flushes it (rolling back a partial write if the append fails). Otherwise, and on the first save or a
  hard-linked log, it writes a file beside it that takes its place, so a killed pure leaves the old log or the new one.
  That can leave a `<id>.jsonl.<number>-<8 hex digits>.tmp`, a copy of the conversation, which a later pure in this
  directory removes. If the last line of a log is cut all the same, pure leaves that line out, says so, and rewrites the
  log cleanly on the next save. It is not written when another process changed it since (see
  [The same session in two windows](#the-same-session-in-two-windows)).

The summary file holds:

| Field | Meaning |
|---|---|
| `id` | The session id |
| `cwd` | The full working directory |
| `title` | The first prompt with text, on one line, at most 200 characters; or the name it was given |
| `named` | `true` when the title came from `/rename`, or from [`name`](json-and-rpc.md#requests) of `--rpc`; saving then keeps it |
| `model` | `provider/model` at the last save |
| `created`, `updated` | Milliseconds since the epoch |
| `turns` | Tasks started |

A damaged summary hides the session from `/resume`; the log stays on disk. To delete a session, delete
both files, and any `.tmp` beside them with its id.

## A session in a file of your choice

```sh
pure --session work.jsonl "start the refactor"
pure --session work.jsonl "continue"
```

`--session <file>` loads the conversation from the file if it exists and writes it back, whole at each save: to a file beside
it that then takes its place (a `<file>.<number>-<8 hex digits>.tmp` that a killed pure left beside it is yours to delete).
It works in every mode and takes precedence over `-c` and `--resume`. A session kept this way is not listed
in `/resume`, and `/resume` is not available in it.

## The log format

A session log is JSON Lines: one event per line, in the order they happened. It is the agent's own
append-only log (the same events `--json` prints, without the streaming ones and without the envelope).
The conversation the model sees is rebuilt from it, so a log can be resumed, replayed or inspected with
standard tools.

| `type` | Fields | Meaning |
|---|---|---|
| `user` | `content`, `steer?` | A prompt, or a steer (`steer: true`) delivered while a task ran. `content` is a string or an array of content blocks |
| `model_response` | `message`, `provider?`, `time?` | One model turn, in the Anthropic Messages format, whichever provider produced it: `content` blocks of type `text`, `thinking` or `tool_use`, plus `model`, `stop_reason` and `usage`. A `tool_use` block may have a `signature`: what the provider wants back with the call. `provider` is the one that answered, and `time` when, in milliseconds since the epoch. Logs from before pure kept them lack both |
| `partial_response` | `text` | An answer that an interrupt or the time limit cut off, as far as it had come, in place of `model_response`. The tokens it took are not known |
| `tool_result` | `id`, `name`, `output`, `isError` | What a tool returned to the model |
| `approval` | `id`, `allow`, `reason?` | The answer to an approval request |
| `done` | `result`, `stopReason`, `turns`, `usage` | The end of a task |

`stopReason` is one of `end_turn`, `max_tokens`, `max_turns`, `refusal`, `interrupted`. `usage` counts
`inputTokens`, `outputTokens`, `cacheReadTokens` and `cacheWriteTokens`.

A short task, from a real run (ids shortened):

```json
{"type":"user","content":"Use the shell tool to run: echo hi. Then reply done."}
{"type":"model_response","message":{"id":"resp_00f5…","type":"message","role":"assistant","model":"gpt-6.3-astra","content":[{"type":"tool_use","id":"call_1_0","name":"shell","input":{"command":"echo hi"}}],"stop_reason":"tool_use","stop_sequence":null,"usage":{"input_tokens":388,"output_tokens":18,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}
{"type":"approval","id":"call_1_0","allow":true}
{"type":"tool_result","id":"call_1_0","name":"shell","output":"Exit code: 0\n\nstdout:\nhi\r\n","isError":false}
```

Because every provider's answer is stored in one format, a conversation started on one provider can be
continued on another with `/model <provider>/<id>`.

## Prompt history

Prompts you send in the TUI also go to `~/.pure/history.jsonl`, one JSON string per line, shared by all
projects. Up and Down on the input walk it. It is separate from the session logs.
