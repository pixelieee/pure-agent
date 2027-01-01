# Sessions

## What is saved

| Mode | Saved |
|---|---|
| `pure` (TUI or `--plain`), `pure --rpc --save` | Yes, under `~/.pure/sessions/` |
| `pure "task"`, `pure --json "task"` | Yes, as a new session (or the one `-c`/`--resume` continues). `--json` gives its id as `sessionId` on `done` |
| `pure --rpc` | Only with `--session <file>`, `-c` or `--resume`, or after an [`open`](json-and-rpc.md#requests) |
| Any mode with `--session <file>` | Yes, to that file |
| Any mode with `--no-session` | No. With `-c` or `--resume` it continues that session without saving over it |

pure saves when a task starts, after each step's tool results and when the task ends, including errors and interrupts. For commands, edits, sub-agents, swarm messages and auto-approved MCP tools, it also saves between approval and execution and after each result. Interrupting a save stops the call.

pure retries failed saves at each step. Two consecutive failures trigger one warning per task in the transcript, on stderr with `pure "task"`, or as [`not_saved`](json-and-rpc.md#events) in `--json` and `--rpc`.

## Continuing

- `pure -c` continues the latest session in this directory. It skips empty sessions and steps awaiting approval. After a crash or closed terminal, it marks running calls as failed and asks the model to check what ran before retrying. Use `pure -c "now add tests"` to run one task and exit.
- `pure --resume 3fa91c07` selects a session by id. A unique prefix works too, as in `pure --resume 3fa`.
- `pure --resume 2` selects the second session in `/resume`.

[`/resume`](slash-commands.md#resume) lists sessions in the current directory. Like `-c`, it resumes only those sessions. The TUI shows the last 10 tasks followed by `── resumed ──`. On exit pure prints the command to continue. `/new` or `/clear` starts a new session and keeps the old one on disk.

## The same session in two windows

Each read waits up to two seconds for a stable log with no active writer. When reopening the current session, pure can skip saving if the version it loads extends all your turns. If a read times out or a required save fails, your conversation stays open with its unsaved turns. Restart a stopped swarm with `/swarm <task>`.

If the windows have different new turns, pure saves yours under a new id and reports it once in the TUI or on stderr. The exit message names the new session. Resume the original id to continue the other window's turns. The new session includes all workers, even those started since the other save. Running workers are copied again when they finish. If pure stops first, the first copy remains.

## Where sessions live

Under `~/.pure/sessions/<project>/`, each session has an 8-digit random hex id (e.g. `3fa91c07`), a log (`<id>.jsonl`), a summary for `/resume` (`<id>.meta.json`) and, for swarms, worker conversations in `<id>.swarm/`. On Linux and macOS, files are private (0600, directories 0700).

- `PURE_HOME` overrides `~/.pure` (`%USERPROFILE%\.pure` on Windows).
- `<project>` pairs the folder name with the first 8 hex digits of the full path's SHA-256, e.g. `my-app-1a2b3c4d`. On Windows pure lowercases the path first.
- pure appends events at the end of the log and calls `fsync`. It reports a conflict if it detects another writer's changes. A writer that ignores the lock can still change the log between the final check and the append.
- Resume reports and skips a cut last line. The next save repairs it. Creation, repair, edits and hard links require full replacement. Only a final save to an unshared log can fall back to writing in place. A later run removes old `<id>.jsonl.<number>-<8 hex digits>.tmp` copies.
- Saves and renames hold `<id>.lock.<n>`. A later read or write retries any pending release by this process. Locks never expire by age. Recovery requires a confirmed exit on this host and, on Linux, a matching PID namespace.
- pure checks file identity, size, timestamps and the first and last 4 KiB. With equal size but changed identity or timestamps it checks the full SHA-256. Interior edits preserving all checks and edits during saves can go undetected.

The summary records `id`, the full working directory (`cwd`), the last saved `model` (`provider/model`), tasks started (`turns`), and `created` and `updated` in milliseconds since the epoch. The `title` comes from the first prompt with text, on one line up to 200 characters. `/rename` and RPC [`name`](json-and-rpc.md#requests) set `named` to `true` so later saves keep your title.

A damaged summary or mismatched `id` hides the session from `/resume`. A summary read error stops the save or rename to protect the name. To delete a session, remove both files and matching `.tmp` files.

## A session in a file of your choice

Run `pure --session work.jsonl "start the refactor"` and then `pure --session work.jsonl "continue"` to reuse the same file. `--session <file>` loads an existing log and rewrites it on each save. It overrides `-c` and `--resume` in every mode, disables `/resume` and hides this session from its list. You can delete leftover `<file>.<number>-<8 hex digits>.tmp` files.

## The log format

The JSON Lines log stores one event per line in order, omitting streaming events and the `--json` envelope. pure rebuilds the conversation from these events. You can replay or inspect them with standard tools.

| `type` | Fields | Meaning |
|---|---|---|
| `user` | `content`, `steer?` | A prompt, or a steer (`steer: true`) delivered while a task ran. `content` is a string or an array of content blocks |
| `model_response` | `message`, `provider?`, `time?` | One model turn, in the Anthropic Messages format, whichever provider produced it: `content` blocks of type `text`, `thinking` or `tool_use`, plus `model`, `stop_reason` and `usage`. A `tool_use` block may have a `signature`: what the provider wants back with the call. `provider` is the one that answered, and `time` when, in milliseconds since the epoch. Logs from before pure kept them lack both |
| `partial_response` | `text` | An answer that an interrupt or the time limit cut off, as far as it had come, in place of `model_response`. The tokens it took are not known |
| `tool_result` | `id`, `name`, `output`, `isError` | What a tool returned to the model |
| `approval` | `id`, `allow`, `reason?` | The answer to an approval request |
| `done` | `result`, `stopReason`, `turns`, `usage` | The end of a task |

`stopReason` is one of `end_turn`, `max_tokens`, `max_turns`, `refusal`, `interrupted`. `usage` counts `inputTokens`, `outputTokens`, `cacheReadTokens` and `cacheWriteTokens`.

A short task, from a real run (ids shortened):

```json
{"type":"user","content":"Use the shell tool to run: echo hi. Then reply done."}
{"type":"model_response","message":{"id":"resp_00f5…","type":"message","role":"assistant","model":"gpt-6.3-astra","content":[{"type":"tool_use","id":"call_1_0","name":"shell","input":{"command":"echo hi"}}],"stop_reason":"tool_use","stop_sequence":null,"usage":{"input_tokens":388,"output_tokens":18,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}
{"type":"approval","id":"call_1_0","allow":true}
{"type":"tool_result","id":"call_1_0","name":"shell","output":"Exit code: 0\n\nstdout:\nhi\r\n","isError":false}
```

All providers use the same log format. Switch providers mid-conversation with `/model <provider>/<id>`.

## Prompt history

The TUI also saves prompts in `~/.pure/history.jsonl`, one JSON string per line. Use Up and Down to browse this history, shared across projects and separate from session logs.
