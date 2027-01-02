# JSON and RPC

Two modes make pure usable from scripts, editors and test harnesses:

| Mode | Lifetime | Input | Output |
|---|---|---|---|
| `pure --json "task"` | One task | The task, as an argument or on stdin | One JSON event per line on stdout |
| `pure --rpc` | Until stdin closes | JSON lines on stdin | JSON lines on stdout |

Both print nothing but JSON lines on stdout. Warnings (a bad settings file, compatible mode) go to stderr.
All other flags apply: provider, model, effort, tools, `--allow`, `--session`, `-c`, `--resume`.

## Envelopes

Every agent event is wrapped in an envelope:

```json
{"seq":3,"agent":"agent","time":1796974536493,"event":{"type":"text","delta":"hello"}}
```

| Field | Meaning |
|---|---|
| `seq` | Increases by one per event within the stream |
| `agent` | Which agent produced it: `agent` for pure itself |
| `time` | Milliseconds since the epoch |
| `event` | The event (below) |

## Events

Durable events are part of the conversation log and are saved in the session file (see
[Sessions](sessions.md#the-log-format)). Live events report progress and are not saved.

| `type` | Kind | Fields | Meaning |
|---|---|---|---|
| `user` | Durable | `content`, `steer?`, `by?` | The task, or a steer delivered at a step boundary. For a swarm's worker, `by` says who wrote the steer: `user` (`steer_worker`) or `lead` |
| `thinking` | Live | `delta` | A piece of the model's thinking |
| `call_writing` | Live | `index`, `name`, `delta` | A piece of the arguments of a tool call that the model is writing: JSON that is not whole yet. For display only, with the limits of `call_written`. `index` counts the calls of the reply from 0, in the order in which they begin; the pieces with one `index`, joined, are its arguments from the beginning, and calls can be written at the same time. A few hosts send a name in parts: the last `name` counts. After a `retry`, a `compaction`, a `failure` or an interrupt the pieces so far are void, and the count begins again with the next reply. Each piece is a line of its own: a file of 200 KB makes about 6 MB of lines |
| `call_written` | Live | `index`, `name`, `input` | The model has written a tool call, and the reply goes on after it. `index` is the one of its `call_writing`. For display only: nothing runs yet, there is no `id`, and a reply that breaks off is asked for again. It comes when the next call begins; with the Anthropic and Responses formats also when text or another item follows. A call that ends the reply does not have it. The call that runs may differ, so go by its `tool_call`: a deferred tool stands here as `tool_call` with `{name, arguments}`, and there with its own name and input; and after an interrupt there is none. The input is the model's, unfiltered: make characters that show nothing or turn the direction of the text visible |
| `text` | Live | `delta` | A piece of the model's answer |
| `model_response` | Durable | `message`, `provider`, `time` | The whole model turn, in the Anthropic Messages format (`model`, `content`, `stop_reason`, `usage`), which provider answered, and when. A `tool_use` block may have a `signature`: what the provider wants back with the call |
| `partial_response` | Durable | `text` | An interrupt or the time limit cut the model's answer off: its text so far, in place of `model_response`. The model sees it with the next prompt, with a `notice` that says so. The tokens it took are not known: neither the log nor a `usage` has them |
| `tool_call` | Live | `id`, `name`, `input` | The model asked for a tool call. For `shell`, `input.description` says in the user's language what the command is for, when the model gave it. These are the model's words, unfiltered, and they may be wrong: shorten them, make characters that can't be seen visible, show them with `input.command` at hand, and where the user is asked, show the command itself |
| `tool_output` | Live | `id`, `delta` | Output the call is producing while it runs (a shell command's stdout and stderr as they come), for display. They stop, and say so, after 1,000,000 characters of one call. Its `tool_result` still holds what the model gets |
| `approval_request` | Live | `id`, `name`, `input`, `permission`, `reason?`, `always?` | The call waits for an answer (`--rpc` only); `reason` when a hook asked for it, or it is an MCP call of a worker; `always`: [what a lasting yes covers](#approvals) |
| `question_request` | Live | `id`, `questions` | `ask_user` waits for an `answer` (`--rpc` only); `id` is the call's |
| `hook` | Durable | `event`, `name`, `id`, `steer?`, `block?`, `ask?`, `input?`, `context?`, `failed?` | What a hook did: refused, asked, rewrote the input, added context, or failed. `steer`: it was about a message sent into the running task; refused, that message shows as no `user` event |
| `approval` | Durable | `id`, `allow`, `reason?` | The answer, from `--allow`, the mode, or the client |
| `tool_result` | Durable | `id`, `name`, `output`, `isError` | What the tool returned to the model: a string, or text and image blocks |
| `instructions` | Durable | `reason`, `files`, `skipped`, `removed?` | The instruction files read when the conversation started (`start`), or the ones edited since (`change`). A file with `kind` `memory` is a [memory](memory.md) file |
| `notice` | Durable | `content`, `source?` | Context the harness added for the model before its next turn |
| `retry` | Durable | `reason`, `time` | A request failed and is being sent again. In the saved session too, with the time (ms since the epoch); the model never sees it |
| `fallback` | Live | `from`, `to` | The API moved the turn to a fallback model (Anthropic) |
| `waiting` | Live | | The model has ended its turn, and the task only waits for [background commands](permissions-and-security.md#background-commands) or the workers of a [swarm](subagents.md#swarm-mode), until the next event of `agent`. A message that is sent now is answered at once. It does not come in the last turn that `--max-turns` allows |
| `subagent_queued` | Live | `path`, `depth`, `role`, `title?`, `after` | A swarm's worker waits to start: for the workers named in `after`, or for room when that is empty. Its `subagent_start` follows, or a `subagent_end` with the reason `interrupted` when it will not start |
| `subagent_start` | Live | `path`, `depth`, `role`, `title?`, `after?` | A [sub-agent](subagents.md) or a swarm's worker started; its events follow with `agent` set to `path`. `role` is the agent it runs as: `general`, `explore` or one of your own. `title` is what the lead calls a worker's task, in a few words; `after`, with a worker's first task, names the workers whose work it builds on |
| `subagent_end` | Live | `path`, `stopReason`, `usage`, `error?`, `unread?` | It ended. `unread`: the texts that the user sent to a swarm's worker and nobody has read; the agent does not get them, so show them to the user. A worker that had to go on with them and could not ends a second time, with no `subagent_start` before it. Its usage is also in the task's `done` (`usage`, and per sub-agent in `children`, with its `provider`, its `model` and the `time` it ended). `stopReason` `"error"`: its run failed (`error` says why), and `usage` is what it spent before |
| `failure` | Durable | `message`, `retryable`, `time` | The task failed, in place of `done`; the error line below follows. Kept in the saved session, so a failed task can be told apart from one still running |
| `done` | Durable | `result`, `stopReason`, `turns`, `usage` | The task ended |

`done` also has `sessionId`, the saved session (for `--resume`; absent with `--no-session`), and `denied`,
the calls the permission check refused (`[{id, name}]`, absent when none). With `--json-schema`, `done` has
`structured`, the JSON answer. `stopReason` is `end_turn`, `max_tokens`,
`max_turns`, `timeout`, `output_invalid` (no valid answer in the `--json-schema` shape), `refusal`, `interrupted` or `blocked` (a hook refused the prompt or stopped the task). `result` is the text of
the last answer that had text. `usage` has `inputTokens`, `outputTokens`, `cacheReadTokens` and
`cacheWriteTokens`.

When a task fails (a network or API error), pure prints one line without an envelope instead of `done`.
`retryable` says whether trying again later may work, and `code` is the exit status that follows:

```json
{"type":"error","message":"openai: the stream stalled (nothing for 60 s)","retryable":true,"code":75}
```

When the conversation can't be saved while a task runs (two saves in a row have failed), pure prints one line without an envelope, once in a task. The task goes
on, and each step tries again:

```json
{"type":"not_saved","message":"cannot save the conversation: ENOSPC: no space left on device, write. The task goes on, and pure tries again at each step."}
```

New event types and fields may be added. Ignore what you do not know.

## --json

```sh
pure --json -P openai -e low -t none "Reply with exactly: hello there"
```

Output from a real run (message id shortened):

```json
{"seq":0,"agent":"agent","time":1796974527195,"event":{"type":"user","content":"Reply with exactly: hello there"}}
{"seq":1,"agent":"agent","time":1796974536425,"event":{"type":"text","delta":"hello"}}
{"seq":2,"agent":"agent","time":1796974536425,"event":{"type":"text","delta":" there"}}
{"seq":3,"agent":"agent","time":1796974536493,"event":{"type":"model_response","message":{"id":"resp_031a…","type":"message","role":"assistant","model":"gpt-6.3-astra","content":[{"type":"text","text":"hello there","citations":null}],"stop_reason":"end_turn","stop_sequence":null,"usage":{"input_tokens":79,"output_tokens":6,"cache_read_input_tokens":0,"cache_creation_input_tokens":0}}}}
{"seq":4,"agent":"agent","time":1796974536494,"event":{"type":"done","result":"hello there","stopReason":"end_turn","turns":1,"usage":{"inputTokens":79,"outputTokens":6,"cacheReadTokens":0,"cacheWriteTokens":0}}}
```

`--json` cannot ask. Edits and commands not covered by `--allow` are denied, and the model sees the
denial:

```json
{"seq":7,"agent":"agent","time":1796975892048,"event":{"type":"tool_call","id":"call_1_0","name":"shell","input":{"command":"echo hi"}}}
{"seq":8,"agent":"agent","time":1796975892048,"event":{"type":"approval","id":"call_1_0","allow":false}}
{"seq":9,"agent":"agent","time":1796975892048,"event":{"type":"tool_result","id":"call_1_0","name":"shell","output":"Nobody can approve this in a non-interactive run, so it was denied. Don't retry it; continue without it, or say what is needed (run again with --allow).","isError":true}}
```

Exit status (`2` includes `--json` without a task):
`0` finished; `1` failed, or stopped by a refusal, `max_tokens` or a hook; `2` bad arguments; `3` stopped at
`--max-turns` or `--timeout`, with what it got done (`pure -c` goes on); `75` a failure that may go away if you try again later
(rate limit, overload, a server error, a dropped connection), after pure's own retries; `130` interrupted
(Ctrl+C); `143` stopped by SIGTERM (the session is saved first).

Extract the answer with `jq`:

```sh
pure --json "summarise README.md" | jq -r 'select(.event.type == "done") | .event.result'
```

## --rpc

`pure --rpc` starts, prints a `ready` line, and waits for commands, one JSON object per line. Lines end at `\n` only.
When the client has closed its end of stdout, pure finds out at the next line it writes; it then stops the task, saves
the session and exits. When the client closes stdin, the running task ends first and `SessionEnd` hooks run; a `models`,
`aside` or `transcript` reply still on its way then has 3 seconds. A `compact` is stopped 3 seconds after stdin closes.

```json
{"type":"ready","provider":"openai","model":"gpt-6.3-astra","effort":"high","session":null,"cwd":"/home/me/project","tools":["read","write","edit","shell"]}
```

`ready` comes at once: it does not wait for the [MCP servers](mcp.md). How each of them is follows in lines of its own
([`mcp_state`](#output)). A task waits until all have connected or failed, at most until 10 seconds after the start or the last
change of the servers over `--rpc`;
it counts as running meanwhile, so `steer` and `interrupt` work. The tools of a server that connects later are announced to the
model before its next turn. `PURE_MCP_WAIT` sets another number of seconds.
A prompt that is interrupted during the wait is not in the conversation: send it again if it still counts. `tools` lacks those of
servers with `"exposure": "direct"`, which are declared when the first task starts.

`session` is the id of the saved session in use, or `null`. Start with `pure --rpc --save` to have conversations saved
as the TUI saves them: from the first task on, at each step, and listed by `sessions`. Without `--save`, `--rpc` saves only
with `-c`, `--resume` or `--session <file>` (a file has no id), and after an `open`
([Sessions](sessions.md#what-is-saved)).

With no credentials for any provider, or only for one of your own that has no default model, `ready` has `"needsSetup":true`, and `provider` and `model` are `null`. The
[requests](#requests) work, and `prompt` is an error until a `setup`, or a `set` with the model of a provider that has
its key.

It is the same when a provider was chosen, by the settings, `PURE_PROVIDER` or `PURE_MODEL`, and
[can't be used](providers-and-models.md#when-the-chosen-provider-cant-be-used), also when another one has its key: nothing goes there
unasked. `ready` and `state` then have a `problem`, for the user, until a `setup` or a `set` with a provider has worked:

```json
{"type":"ready","provider":null,"model":null,"needsSetup":true,"problem":"the saved provider \"corp\" can't be used: CORP_KEY is not set","effort":"high","session":null,"cwd":"/home/me/project","tools":["read","write","edit","shell"]}
{"type":"error","message":"no provider is set up: the saved provider \"corp\" can't be used: CORP_KEY is not set"}
```

The second line answers a `prompt`. A `models` request still asks a provider whose key is set for its list, so that a client can
offer it. A provider that `-P` or `-m` names and that can't be used stops pure at the start, with exit
code 2 and the reason on stderr; for `anthropic` without credentials it is `needsSetup`.

### Input

| Message | Effect |
|---|---|
| `{"type":"prompt","content":"..."}` | Start a task. While a task runs, the same as `steer` |
| `{"type":"steer","content":"..."}` | Add a message to the running task at its next step. Its `user` event says that the task took it: one that comes in the last turn that `--max-turns` allows, or as the task ends, is not taken and in no log: send it again |
| `{"type":"approve","id":"<tool call id>","allow":true}` | Answer an `approval_request`, with its `id` as it came: the calls of a sub-agent or a worker have ids of their own, such as `#2#call_1_0` or `docs#1#call_1_0`. One for a call that does not wait does nothing. Optional `"reason"` is shown to the model on a denial. With `"always":true` it is a [lasting yes](#approvals); with a `req` too, the reply is `state` |
| `{"type":"answer","id":"<id>","answers":[["<label>"]]}` | Answer a `question_request`: per question, the chosen labels or typed text (`[]` skips it). Without `answers` the questions are dismissed; optional `"reason"` tells the model why |
| `{"type":"interrupt"}` | Stop the running task. Queued tools are cancelled, and permission checks that finish after the interrupt do not request approval. With `"keep":true`, [commands in the background](permissions-and-security.md#background-commands) go on, also the one that the task is at, and the next task hears of their ends: for a client that sends another message at once |
| A [request](#requests) | Ask about the session or change it: one reply each |

Only the literal `true` approves; any other `allow` value denies. `always` counts only as the literal `true`, with `"allow":true`. `content` must be a non-empty string.

`prompt`, `steer` and `aside` may carry pictures: `"images":[{"media_type":"image/png","data":"<base64>"}]`, at most 20,
each a PNG, JPEG, GIF or WebP of at most 5 MB in base64, and at most 20 MB together. `content` may then be missing or
empty. The model gets them before the text, and the `user` event has them as image blocks. A message with a picture over a
limit, or whose bytes are not of its `media_type`, is refused with an `error`.

A picture stays in the conversation and is sent with every request. When the provider refuses it (its model takes no
pictures, or this one is damaged or too large for it), the task fails, and so does every later one: go on with `reset`, or
with `set` to a model that takes the picture. The pictures of many messages can also pass the provider's limit for a
request.

Any message may carry `req`, a string or a number of your choice. Its reply, or the `error` line it causes, carries the
same `req`. The events of a task, and its failure, do not.

### Requests

| Message | Reply | While a task runs |
|---|---|---|
| `{"type":"state"}` | `state` | Yes |
| `{"type":"set","model":"openai/gpt-6.3-astra","effort":"low","mode":"plan","swarm":true}` | `state` | `mode` alone; else `busy` |
| `{"type":"models"}` | `models` | Yes |
| `{"type":"sessions"}` | `sessions` | Yes |
| `{"type":"search","text":"json parser","cwds":["/home/me/project"],"limit":40}` | `search` | Yes |
| `{"type":"usage","days":30}` | `usage` | Yes |
| `{"type":"open","id":"3fa91c07"}` | `opened` | `busy` |
| `{"type":"rename","title":"..."}` | `state` | Yes |
| `{"type":"name"}` | `name` | Yes |
| `{"type":"aside","content":"..."}` | `aside` | Yes; with `steer` only then |
| `{"type":"workers"}` | `workers` | Yes |
| `{"type":"open_worker","name":"parser"}` | `worker_opened` | Yes |
| `{"type":"steer_worker","name":"parser","content":"..."}` | `worker` | Yes |
| `{"type":"stop_worker","name":"parser"}` | `worker` | Yes |
| `{"type":"background_commands"}` | `background_commands` | Yes |
| `{"type":"move_to_background"}` | `moved_to_background` | Yes |
| `{"type":"stop_background_command","id":"sh-7k2m"}` | `background_command` | Yes |
| `{"type":"reset"}` | `state`; none without a `req` | `busy` |
| `{"type":"compact","focus":"the failing tests"}` | `compacted` | `busy` |
| `{"type":"transcribe","provider":"openai","model":"gpt-transcribe","audio":{...}}` | `transcript` | Yes |
| `{"type":"providers"}` | `providers` | Yes |
| `{"type":"setup","provider":"openai","key":"...","save":true}` | `state` | `busy` |
| `{"type":"check_provider","name":"openai"}` | `provider_check` | Yes |
| `{"type":"remove_provider","name":"relay"}` | `provider_removed` | `busy` |
| `{"type":"settings"}` | `settings` | Yes |
| `{"type":"save_settings","settings":{"mode":"plan","swarm.workers":8}}` | `settings` | Yes |
| `{"type":"instructions"}` | `instructions` | Yes |
| `{"type":"user_instructions"}` | `user_instructions` | Yes |
| `{"type":"save_user_instructions","text":"Answer briefly.\n","version":"e0b7…"}` | `user_instructions` | Yes |
| `{"type":"memory"}` | `memory` | Yes |
| `{"type":"remember","text":"The staging server is on port 4000","level":"project"}` | `memory` | Yes |
| `{"type":"accept_memory","id":3,"text":"The server is on 4001","level":"global"}` | `memory` | Yes |
| `{"type":"drop_memory","id":3}` | `memory` | Yes |
| `{"type":"forget","level":"project","line":"- 2026-12-27: The staging server is on port 4000"}` | `memory` | Yes |
| `{"type":"restore_memory","level":"project","line":"- 2026-12-27: The staging server is on port 4000","at":3}` | `memory` | Yes |
| `{"type":"undo_memory","n":2}` | `memory` | Yes |
| `{"type":"skills","reload":true}` | `skills` | Yes |
| `{"type":"enable_skill","name":"deploy","enabled":false}` | `skills` | Yes |
| `{"type":"hooks"}` | `hooks` | Yes |
| `{"type":"enable_hook","id":"77b2…","enabled":false}` | `hooks` | Yes |
| `{"type":"save_hook","hook":{"event":"PostToolUse","matcher":"edit\|write","command":"npm run format","timeout":30}}` | `hooks` | Yes |
| `{"type":"remove_hook","id":"77b2…"}` | `hooks` | Yes |
| `{"type":"approve_hooks","ids":["5d41…"]}` | `hooks` | Yes |
| `{"type":"revoke_hooks","ids":["5d41…"]}` | `hooks` | Yes |
| `{"type":"mcp"}` | `mcp` | Yes |
| `{"type":"reload_mcp"}` | `mcp` | Yes |
| `{"type":"save_mcp","name":"docs","server":{"enabled":false},"version":"c41f…"}` | `mcp` | Yes |
| `{"type":"remove_mcp","name":"docs","version":"c41f…"}` | `mcp` | Yes |
| `{"type":"approve_mcp","ids":["9a0c…"]}` | `mcp` | Yes |
| `{"type":"revoke_mcp","ids":["9a0c…"]}` | `mcp` | Yes |
| `{"type":"reconnect_mcp","name":"docs"}` | `mcp` | Yes |
| `{"type":"agents"}` | `agents` | Yes |
| `{"type":"set_agent","name":"explore","model":"openai/gpt-6.3-astra","effort":"low"}` | `agents` | Yes |
| `{"type":"save_agent","agent":{"name":"reviewer","description":"...","prompt":"..."},"name":"critic"}` | `agents` | Yes |
| `{"type":"remove_agent","name":"reviewer"}` | `agents` | Yes |

```json
{"type":"state","req":1}
{"type":"state","provider":"openai","model":"gpt-6.3-astra","effort":"high","mode":"ask","session":"3fa91c07","title":"add a retry","cwd":"/home/me/project","running":false,"swarm":false,"stats":{"tasks":1,"turns":4,"input":18240,"output":911,"cacheRead":12800,"context":5120},"contextWindow":400000,"req":1}
```

- **`state`.** `title` is the session's name or its first prompt, and `""` before there is one. `stats` counts the
  conversation: tasks, model turns, tokens (`input` includes cache reads and writes; the summaries of a compaction and the sub-agents of finished tasks count too), and `context`, the size of the last
  request and its answer. `contextWindow` is `null` while it is not known: it comes from the
  [model lists](providers-and-models.md#model-lists), which are kept from the last run and read for `models` and once the
  conversation is large. `effort` is the level the next task sends; in Anthropic-compatible mode (`--compat`) it is kept
  but not sent.
- **`set`.** Give at least one of the four. It holds for this process only: your settings keep their defaults. When one
  is refused, none changes.
  - `model` is `<provider>/<id>`, or an id of the current provider, from the next task. `effort` too counts from the next
    task; a level the model does not take becomes the nearest one it does, as far as the model lists say what
    it takes. The level you gave comes back with a model that takes it.
  - `mode` is a [permission mode](permissions-and-security.md#permission-modes): `ask`, `accept-edits`, `plan` or `auto`. It
    counts at once, also for a task that runs. The calls that wait for an answer are decided again, a sub-agent's and a
    worker's too: what the new mode runs is approved, `plan` refuses all but those of [`askInPlan`](mcp.md#fields) and, on
    macOS and Linux, commands that only read, which run unless they are a worker's, and the rest go on waiting, as do those that a hook or a protected
    path asks about. An `approval` event says what became of each. The calls of one model
    turn are checked together, before the first of them runs: those already let through still run (`interrupt` stops
    them). The mode stays after `open` and `reset`. `--rpc` starts in `ask`, whatever the `mode` setting says. `yolo`
    cannot be set; after `--yolo`, setting any mode puts the protected paths back. What `--allow` covers runs in every mode.
    In `plan` mode the `content` of a task's `user` event is a list of text blocks, with a note about the mode as the last.
  - `swarm` turns [swarm mode](subagents.md#swarm-mode) on, as `/swarm` does, or off, from the next task; the agent is told.
    Off, it has its own tools again, and a saved conversation keeps its workers' for the next time swarm mode is on. A
    `reset` or an `open` turns it off too; `state` says how it is.
- **`models`.** `{"type":"models","models":[{"provider","id","name","contextWindow","efforts"}]}`: the models of the current
  provider, of OpenAI, and of your own providers whose keys are set. `name`, `contextWindow` and `efforts` are left out
  when the provider does not give them; `efforts` is `[]` for a model without an effort setting. The lists of the last run
  are used at once and refreshed for the next `models`; the current
  provider, and one set up in this process, is waited for when it has none, up to 15 seconds. A provider
  that fails to answer (offline, a wrong key) has no models in the reply, or those of the last run; the next `models` asks
  the current provider again. Other messages are read meanwhile, so its reply may come after theirs.
- **`sessions`.** `{"type":"sessions","cwd","sessions":[...]}`: the saved sessions of this directory, newest first, as in
  their [summary files](sessions.md#where-sessions-live). An absolute `"cwd"` lists another directory's; they can only be
  opened by a pure started there.
- **`search`.** Find saved conversations by what was said in them, newest first:

  ```json
  {"type":"search","text":"json parser","hits":[{"id":"3fa91c07","cwd":"/home/me/project","title":"Fix the import","updated":1790000000000,"role":"assistant","event":14,"line":"the JSON parser stops at the first comma","marks":[[4,8],[9,15]]}],"more":false,"cut":0}
  ```

  - `cwds` are the directories whose conversations are searched, as absolute paths, at most 1000; without it, this one's. `limit` is 1 to 200,
    default 40; `more` says that it was reached before all were read.
  - Every word of `text` has to be in one message, a prompt or an answer, or in the title. Upper and lower case are the same, and
    a word is also found inside a longer one. What tools were given and gave is not searched.
  - There is one hit for a conversation: its newest message with the words. `event` is the place of that message in the
    `events` that `open` gives, counted from 0. With `"role":"title"` only the title has the words, and there is no `event`.
  - `line` is the text around the words, on one line; `marks` says where they are in it (start and end, in UTF-16 units).
  - Each log is read anew, up to 32 MiB from its start. `cut` is the number of conversations that go on after that.
  - A new `search` ends the one that still runs, which is answered with an `error`.
- **`usage`.** The tokens that the saved conversations of all your projects used today and on the days before, `days` in all (1
  to 366; 30 when left out). They are read from disk, and none is opened. Other messages are read meanwhile. Unlike `sessions` and
  `search`, the reply names conversations of every project, with their directories and titles. It is:

  ```json
  {"type":"usage","days":[{"day":"2026-12-27","provider":"openai","model":"gpt-6.3-astra","input":18240,"output":911,"cacheRead":12800,"cacheWrite":0,"turns":4}],"tasks":[{"id":"3fa91c07","cwd":"/home/me/project","title":"add a retry","input":18240,"output":911,"cacheRead":12800,"cacheWrite":0}],"more":false,"cut":0}
  ```

  - `days` has one entry for each day, provider and model, the latest day first. A day goes by your time zone. `input` includes
    `cacheRead` and `cacheWrite`, as in `stats`. `turns` counts the model turns of conversations and swarm workers; sub-agents and the
    summaries of a compaction add tokens only, a sub-agent on the day it ended. After 5,000 entries, what is left of a day is
    in one without `provider` and `model`.
  - `tasks` has the conversations that used most in that time, at most 20, the largest first, each with its workers and
    sub-agents. `more` says whether there are others.
  - Conversations from before pure had this request do not say when a model turn was, nor which provider answered: there is no
    `provider`, nor a `model` for sub-agents and summaries. The `day` is known only when the conversation was started and last
    saved on the same one; else the entry has no `day`, stands at the end, and counts if the conversation was last saved in that time.
    In `tasks`, tokens without a time count only for a conversation that was started in that time: else they may be from before.
  - What one conversation took over from another, as when two windows went on with the same one, counts once.
  - `cut` is the number of conversations left out: one that can't be read, the oldest ones, when they were not reached in 5
    seconds, and one whose logs hold more than what is left of a gigabyte. When not even the files were found in that time, it
    is at least 1.
  - Not in it, as pure does not save them: conversations without a saved session, or in a file of your choice (`--session`), side
    questions, `/review`, names, answers that were cut off or failed on the way (their tokens come with the whole answer only), and
    the sub-agents of a task that failed. pure knows no prices.
- **`open`.** End this conversation and continue a saved one of this directory, by its whole id. The reply is
  `{"type":"opened","state":{...},"events":[...]}`: the `state` line, and the conversation so far as [events](#events)
  without envelopes, from its first task on. Each model turn comes as `text` and `tool_call` events and then its
  `model_response`; each task ends with its `done` or `failure`. `retry` events are left out. The model and effort stay as
  they are. A conversation that is not saved (`session` is `null`) is dropped. The session that is already open can be
  opened again, to read what another pure added to it; turns that only this process has then move to a new session, with a
  line on stderr. Not with `--session` or `--no-session`.
- **`rename`.** Name the session, as [`/rename`](slash-commands.md#rename) does.
- **`name`.** Ask the model for a short name for the session and save it as `rename` does. The reply is
  `{"type":"name","session":"3fa91c07","title":"Retry for the upload client"}`. pure never asks for one by itself.
  - The model gets the first message with text, and the answer to it once that task is done
    ([what it is sent](what-pure-sends.md#names)): ask after the first `user` event, or after the first `done` for a name
    that knows the answer. The name is in the language of the message.
  - A session that has a name keeps it: the reply gives that name, and the model is not asked. A `rename` that comes while
    the model is asked counts too. In `sessions`, `named` says which have one.
  - The request is one of its own, at the lowest effort: the conversation, its log and its prompt cache do not change.
    Other messages are read meanwhile, and after an `open` or a `reset` the name still goes to the session it was
    asked for (`session` in the reply).
  - The reply is an `error`, and the title stays, when the model gives no name or takes longer than 30 seconds, when there is
    no text to name, and in a conversation that is not saved (`session` is `null`).
- **`aside`.** `{"type":"aside","text":"...","tools":[]}`: the answer to a side question, as [`/btw`](slash-commands.md#btw)
  gives it: from the conversation so far, nothing is kept, and `tools` names the tools it tried, which did not run. Other
  messages are read meanwhile.
  - With `"stream":true` the words come as the model writes them, in lines `{"type":"aside_text","delta":"..."}` with the `req` of
    the request, before the `aside` line, which has the whole answer without blanks at its ends: go by that one. After an
    `error` the words that came are no answer, and the task is not told of them.
  - With `"steer":true` the message is answered at once **and** goes to the running task, as `steer` does, with a
    [notice](what-pure-sends.md#answers-while-a-task-runs) of what was answered. When the task has ended by then, or
    ends before it takes the message, the message starts a new one. Several such messages reach the task in the order in
    which you sent them.
  - While the task only waits (see the event `waiting`) there is no answer beside it, and `text` is empty: the task takes the message and
    answers at once. In the last turn that `--max-turns` allows, the task ends instead, and the message starts a new one.
  - `UserPromptSubmit` [hooks](hooks.md) run when the task takes the message, not before the answer at once, which has the
    message in its request. A client whose user has such a hook sends `steer` instead. A message that a hook refuses goes
    to no task: the `hook` event has `steer` and `block`.
  - The reply has `"steered":true` when the message went on this way. If there is no answer, or none within 30 seconds, the
    reply is an `error` that has `steered` too: the message goes on all the same, without a notice.
  - `"steered":false`: the message goes to no task. So it is with what was sent before an `interrupt`, before the task was
    stopped in another way (Ctrl+C), or before `open` or `reset` changed the conversation, and with an answer that comes
    when stdin is closed and the task has ended. A message with `true` that the task had not taken yet, which shows as a
    `user` event, is dropped in these cases as well.
- **`steer_worker`, `stop_worker`.** Step in with one worker of a [swarm](subagents.md#swarm-mode), by its name. A message reaches
  a worker at its next step; one that is not working takes none: ask the agent to go on with it. A message that nobody has read
  when the worker ends, and that it does not go on with, comes back in `unread` of its `subagent_end`. A worker that is stopped
  keeps its conversation, and the agent is told that the user stopped it; the reply comes when its process has ended,
  and other messages are read meanwhile. The reply is the worker as it is then:
  `{"type":"worker",...}` with the fields of `workers`.
- **`workers`, `open_worker`.** The workers of this conversation, in the order in which they were started, and what each did, also after
  `open` and while swarm mode is off (with `--session <file>`, those whose start is in that file):

  ```json
  {"type":"workers","workers":[{"name":"parser","role":"general","title":"Fix the date parser","state":"done","began":1798340000000,"ended":1798340085000,"tasks":1,"turns":6,"usage":{"inputTokens":5210,"outputTokens":1804,"cacheReadTokens":22016,"cacheWriteTokens":0}}]}
  ```

  `state` is `queued`, `working`, `done`, `stopped` or `failed`. One that is `queued` has not begun its
  task: it waits for those named in `after`, or for room. `after` has the names of those whose work it builds on, in every state; one that was given up and that the lead starts without them has none. `began` and `ended` are the
  times of its last task in ms since 1970 (`began` is 0 before a worker's first, and for one that an older version kept); there is no `ended`
  for one that never began, nor while it is `queued` or works, but then `doing`, the tool that runs, with its command or file as `detail`, and `since`, when that began. While its
  model writes there are no `doing` and `detail`. `title` is there when the lead gave one. `open_worker` answers
  `{"type":"worker_opened","name","events":[...]}` with events as `open` has them. Their `id`s are the worker's own, without the
  prefix that they have while it works. For a worker at work they go to what it saved last, and a call that still runs has no
  `tool_result`; the rest came as live events.
- **`background_commands`, `stop_background_command`.** The [background commands](permissions-and-security.md#background-commands) of this
  conversation that run or have ended, oldest first, and the end of one that runs. Both show a command with the fields of the
  [`background_command`](#output) line. The reply to a stop comes when the command has ended, with what it started, and other messages
  are read meanwhile; for one that has ended already it comes at once and says how. The agent is told that the user stopped it.
- **`move_to_background`.** The command that the task waits for goes on in the background, and the agent goes on at once, as with Ctrl+B in
  the terminal. `moved` in the reply is how many commands that were: 0 when the task waits for none. A `background_command` line tells of each.
  The later calls of the same turn that change something [do not run](permissions-and-security.md#background-commands), and in the last turn that
  `--max-turns` allows, the command is stopped a moment later, with the task.
- **`reset`.** Start a new conversation. With `--save`, or after a saved one, it is a new saved session, and the old one
  stays.
- **`compact`.** Summarize the conversation and go on from the summary, as [`/compact`](slash-commands.md#compact) does; `focus`,
  which may be left out, says what the summary should keep. The reply is `{"type":"compacted","before":120345,"after":21002,"state":{...}}`:
  the size of the conversation in tokens before and after, and the `state` line, whose `context` stays that of the last
  request until the next one.
  - It takes one model request, which can take minutes: keep the input open until the reply comes. When the input is closed,
    the summary has 3 seconds more; then it is given up, and the conversation stays as it was. The messages that you send meanwhile, `interrupt` too, are read after it.
  - The reply is an `error`, and the conversation goes on as it was, when there is nothing to summarize, a `PreCompact` hook
    refuses or the summary fails. It is `busy` also while an `aside` with `steer` is still to be answered, as its message may
    start a task.
- **`transcribe`.** Write down a recording, for dictation. The reply is `{"type":"transcript","text":"..."}`, with `""` when
  nothing is said. The words go to the client only: send them with a `prompt` if they are meant for the agent.
  - `provider` is `openai`, `openai-compatible` or one of your own with `api` `chat` or `responses`, and `model` is a speech
    model of it, which finds out the language. The recording goes to that provider's `/audio/transcriptions`, with its key and address,
    whichever provider the agent uses. `models` does not list OpenAI's speech models.
  - `audio` is `{"media_type":"audio/webm","data":"<base64>"}`: WebM, Ogg, WAV (`audio/wav`), MP3 (`audio/mpeg`), MP4
    (`audio/mp4`) or FLAC, at most 25 MB in base64. What a browser adds, as in `audio/webm;codecs=opus`, is left out. Not
    every host takes all of them.
  - The recording is sent again only when the host can't have worked on it: no connection, a 429 or a 503.
  - The reply is an `error` when the provider has no key, has no speech to text, or refuses.
- **`providers`.** `{"type":"providers","providers":[{"name","configured","baseURLSet"}]}`: `openai`, `anthropic` and your own
  providers; whether each can be used (its key is there, or it needs none), and whether a base URL is set for it.
- **`setup`.** Set a provider up and switch to it, as [`/provider`](slash-commands.md#provider) and the first-run setup do.
  - `provider`: `openai`, `anthropic`, one of your own, or the name of a new one, which needs `api` (`chat`, `responses` or
    `anthropic`) and `baseURL`. `openai` takes a `baseURL` too, or `null` for its official API. `anthropic` does not: a
    key for it goes to `ANTHROPIC_BASE_URL` when that is set (`baseURLSet` in `providers`), else to the official API.
  - `key`: leave it out, or empty, for an endpoint that needs none, or to keep the key the provider has. A new `baseURL`
    always needs its key again, and a new key for `openai` needs the `baseURL` when one is set already, so that a key never
    goes to an address it was not given for.
  - `model`: the default model. A provider of your own that has none is set up but not in use: read its `models`, then send
    `setup` again with `provider`, `model` and `save`, or `set` for this process only.
  - `save`: `true` writes the key to `~/.pure/credentials.json`, and the provider and model to `~/.pure/config.json` as the
    default. `false` keeps all of it in this process. When the default can't be written, the reply is an `error` that says
    so; the provider is in use all the same.

  pure puts neither the key nor the base URL in a reply, an error or a log of its own. An endpoint's error text is passed
  on, less what [Keys and logs](permissions-and-security.md#keys-and-logs) says is taken out. When the
  address in `ANTHROPIC_BASE_URL` can't be reached, the error names its host. What was saved is said on stderr. The next start
  may still use something else: a key in the environment, `PURE_PROVIDER` and a project's own settings win.
- **`check_provider`.** Ask a provider, by its name in `providers`, for its model list, with the key and the address that it
  has now, for example after a `setup`. The reply is
  `{"type":"provider_check","name":"openai","result":"ok","models":42}`. It takes at most 15 seconds; other messages are read
  meanwhile. The provider in use stays the same.

  | `result` | Meaning |
  |---|---|
  | `ok` | It gave a model list with this many `models`. Some services give it to anyone, so only the first message proves the key |
  | `unknown` | It gives no model list (none, an empty one, or a 404). Many endpoints have none, so this is no failure: the first message will tell |
  | `no_key` | It has no key; nothing was sent. `openai-compatible` needs none, so it is asked without one |
  | `key_refused` | It refused the key |
  | `wrong_address` | There is no address, it does not start with `http://` or `https://`, there is no such host, or what answers there is not a model API. A computer that is offline finds no host either |
  | `no_connection` | Nothing could be reached at the address |
  | `timed_out` | No answer in time |
  | `failed` | It answered with another error, such as a rate limit |

  All but `ok` and `no_key` may have a `message` with the original words, less the key and the address.
  When the address has a user name, a password or a query, the endpoint's words are left out: they could quote those.
- **`remove_provider`.** Forget a provider, by its name in `providers`: its key goes from `~/.pure/credentials.json` and from
  this process, with a base URL saved beside it. One of your own also goes from `providers` in
  `~/.pure/config.json`. When it was the default there, `provider` and `model` go too. It cannot be undone. The reply is
  `{"type":"provider_removed","name":"relay","kept":[],"state":{...}}`, with a `notice` for the user when a project's file has
  named the provider that is used now, or one that can't be used.
  - `kept` names what is still there: `{"name":"OPENAI_API_KEY","reason":"environment"}` for a variable that your environment
    sets, which pure does not change, `"shared"` for a key that another provider uses too, or `"unused"` for a saved key that is
    named like one of this provider's, such as `RELAY_2_API_KEY`, but that no provider uses: an earlier pure may have left it, or
    something else of yours may need it. For `anthropic` it may also be
    `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_CUSTOM_HEADERS` or `ant profile`. With a key from the environment, `openai` and `anthropic`
    can still be used.
  - A request that is under way, such as a worker's or that of an `aside`, still ends with the old key. MCP servers that were
    started with it, and other pure processes, keep it until they end. `reconnect_mcp` starts a server with the old key again;
    `reload_mcp` reads its file anew.
  - `state` is the `state` line, with the provider in use now. When the one that was in use is gone, that is the one that `-P` or
    `-m` named at the start, if it is still there, else the one the next pure would start with; when there is none either, `provider` and `model` are `null`, and `prompt` is an error until a `setup`.
    So it is, with a `problem`, when a provider is still chosen that can't be used, as `PURE_PROVIDER` may name the one that is
    gone: another one that has its key is not used in its place. A `problem` that was there before stays while its cause does.
  - A key of `openai` or `anthropic` that one of your own providers uses is not removed: the reply is an `error` that names
    the provider, and nothing has changed. The same holds when a file can't be read or written, or does not hold a JSON object.
- **`settings`.** Your [settings](configuration.md#settings-files), read anew. For each field, `value` is what the next pure
  started in this directory uses, with this environment and no flags. This process keeps what it started with: `state` has
  its model, effort and mode, and `set` changes them.

  ```json
  {"type":"settings","file":"/home/me/.pure/config.json","projectFile":"/home/me/project/.pure/config.json","settings":{"effort":{"value":"low","source":"environment","variable":"PURE_EFFORT","user":"max"},"mode":{"value":"plan","source":"user","user":"plan"},"swarm.tokens":{"value":null,"source":"default"}},"problems":[]}
  ```

  - The fields are `provider`, `model`, `effort`, `mode`, `thinking`, `toolOutput`, `compaction.auto`,
    `compaction.reserveTokens`, `repeatGuard`, `protectedPaths`, `shell`, `swarm.workers`, `swarm.tokens`, `memory` and `narrate`; the example
    shows three.
  - `source` is `user`, `project`, `environment` (`variable` names it) or `default`. `user` is what your file says, also when
    something else wins; it is left out when your file says nothing.
  - `value` is `null` for a `provider` and `model` when none is set up or the chosen one can't be used, for `swarm.tokens` without a limit, and for
    `compaction.reserveTokens` when it goes by the window.
  - `problems` lists what is wrong in the two files, as pure says on stderr when it starts, and the values at which the next
    pure would stop, such as a model whose provider has no key. Keys and base URLs are never in the
    reply; `providers` says which are set.
  - `mode` is where the TUI starts. `--rpc` starts in `ask` all the same, so that no file makes it run more unasked: a client
    that wants your default sends it with `set`. With `"source":"project"` it comes with the repository, and is
    as strict as yours or stricter.
- **`save_settings`.** Change fields of `~/.pure/config.json`, by the names above; the reply is `settings` after it. All other
  fields stay, also those that pure does not know. Values are checked as in the file, and when one is refused, none is saved.
  - `null` removes a field, which puts its default back. `"repeatGuard":false` turns the guard off, `null` on again.
  - Another `provider` needs its `model` in the same message, or `"model":null` for the provider's default.
  - What the next pure would stop at is refused, such as a `provider` without its key or its endpoint, or an unknown `effort`. Save the
    key first, with `setup`.
  - `shell` is the full path of a program, on Windows also without its `.exe`, or the name of one on `PATH`. It has to be there.
  - A file that does not hold a JSON object is left as it is, and the reply is an `error`.
- **`instructions`.** The [instruction files](instructions.md) as the next task will have them, in the order in which the model
  reads them:
  `{"type":"instructions","off":false,"files":[{"path","source","bytes","truncated"}],"skipped":[{"path","reason","bytes"}]}`.
  - `source` is `user` or `project`. `bytes` is the size of the whole file, and `truncated` is there, as `true`, when the
    model gets only its beginning.
  - `reason` is `empty`, `shadowed` (a `CLAUDE.md` beside an `AGENTS.md`), `budget` (over the size for all files together, so
    only named to the model), `too-large`, `outside-root` (a link out of the repository) or `unreadable`.
  - `off` is `true` with `--no-context-files`.
- **`user_instructions`.** Your own instruction file, whole:
  `{"type":"user_instructions","file":"/home/me/.pure/AGENTS.md","text":"Answer briefly.\n","version":"e0b7…"}`. It is
  `~/.pure/AGENTS.md`, or `~/.agents/AGENTS.md` when only that one says something; other agents may read that one too, so show
  `file`. When there is none, `text` is empty and `version` is `null`. It is an `error` when the file is over 1 MiB or not in UTF-8.
- **`save_user_instructions`.** Put `text` in its place. `version` is that of the text that was changed, and has to be there: if
  the file has changed since, nothing is saved, and the `error` says so. The reply is `user_instructions`. The model hears of the
  change [as of any other](instructions.md). A project's files are not written.
- **`memory`.** The two [memory](memory.md) files as they are now, the global one first:
  `{"type":"memory","off":false,"limit":4096,"files":[{"level","path","text","bytes","given","problem"}],"suggestions":[{"id","level","text","time","session","outside"}],"saved":[{"n","added","removed"}]}`.
  - `level` is `global` (all projects) or `project`. A file that is not there is listed too, with an empty `text` and 0 `bytes`.
  - `text` is the whole file, and `bytes` its size. `given` is how many bytes of it, from the start, the model gets: at most `limit`.
  - `problem` is there when the file, or a part of it, is not used, and says why in words that follow the path.
  - `off` is `true` when a new conversation gets no memory: with `--no-context-files`, the `core` preset or `"memory": false`.
  - `suggestions` are what the model [suggests](memory.md#suggestions), the oldest first. `time` is in ms since the epoch, `session` the saved
    conversation it comes from, when it is saved. `outside` lists what that one had read that neither the user nor the project wrote, such as
    `mcp:docs` or `example.com`: show it. Ask for `memory` after a `tool_result` of `remember` to see a new one.
  - `saved` lists the changes that the model [made by itself](memory.md#what-the-model-keeps) since pure started and that can
    be taken back, the oldest first, at most the last 50: `{"n":2,"added":{"level","line"},"removed":{"level","line","at"}}`, with `added`, `removed` or both. A higher `n` than before
    is a new one: show the user what was saved, as plain text (a line that went stands there as it was in the file), with a way to take it back. A client that does not show `saved` leaves the user without a word of
    it: set `"memory": "ask"` then. One whose line was changed again since is not in the list; it comes back when the later change is taken back.
- **`undo_memory`.** Take back the change that `saved` gave with this `n`, whichever it is. The reply is `memory`. When its line was changed again since, it is
  an `error`: take back the later change first.
- **`accept_memory`.** Save the suggestion with this `id`; `text` and `level`, which may be left out, change it. Send the `text` that the
  user saw, and just that is saved. The reply is `memory`
  with `added`, as for `remember`. When it can't be saved, it is an `error` and the suggestion goes on waiting. Send it only when the user
  has seen the text and agreed.
- **`drop_memory`.** Take the suggestion off the list. The reply is `memory`.
- **`remember`.** Add `text` to a memory file, as [`/remember`](memory.md#remember) does: `level` is `project` (the default) or `global`. The
  reply is `memory`, with the line as it stands in the file: `"added":{"level","line"}`. Send only what the user typed or
  agreed to. It is an `error`, and nothing is saved, for all that `/remember` refuses.
- **`forget`.** Take a line out again: the last one in the file of this `level` that is `line` to the letter, such as `added` gave it.
  The reply is `memory` with `"removed":{"level","line","at"}`, where `at` is how many lines of the file stood before it; when there is
  no such line any more, it is an `error`.
- **`restore_memory`.** Undo a `forget`: send back what its `removed` gave, and the line stands where it was, as it was. The reply is
  `memory`. The place is a number of lines, so a line that was added above it meanwhile moves it, and sent twice the line is there
  twice. It ends as the file's lines usually do, also where they are mixed or the last one had no end. Its length, the limit of the
  file and secrets are not checked: the line was there before.
- **`skills`.** The [skills](skills.md):
  `{"type":"skills","skills":[{"name","description","source","path","modelInvocable","userInvocable","enabled"}],"loadable":true,"problems":[]}`.
  With `"reload":true` they are looked for again first, as `/skills reload` does, and the model hears of changes before its
  next turn.
  - `source` is `project`, `user`, or `path` for one from the `skills.paths` setting; `path` is the skill's directory.
  - `userInvocable`: a message that starts with `/skill:<name>` runs it: a `prompt`, a `steer`, or an `aside` with `steer`. `modelInvocable`: the model may load it by itself.
  - `loadable` is `false` when the conversation began without a skill that the model may invoke. If one is there now, it can
    load it after a `reset`.
  - `enabled` is `false` for one that is turned off: neither the model nor `/skill:<name>` has it.
  - `problems` says which files were skipped or have something that does not count, and why.
- **`enable_skill`.** Turn the skill of this name off, or on again, whoever's it is. It is saved in `skills.disabled` of
  `~/.pure/config.json`, so it holds in every project. The skills are looked for again, and the reply is `skills`.
- **`hooks`.** The [hooks](hooks.md), as `/hooks` lists them, each with all that an approval covers:

  ```json
  {"type":"hooks","hooks":[{"source":"project","file":"/home/me/project/.pure/config.json","event":"PreToolUse","matcher":"shell","command":"sh check.sh","timeout":30,"id":"5d41…","scripts":["/home/me/project/check.sh"],"status":"pending"}]}
  ```

  - `source` is `user`, `project`, or `claude` for Claude Code's, which are listed and never run. `status` is `runs`, `off`,
    `pending` (waits for approval) or `listed`.
  - `command` is a string or a list of strings. `matcher`, `shell`, `timeout`, `onFailure` and `name` are there when the hook
    has them.
  - Your own hooks are listed with their whole commands too. A client that shows or keeps the list shows a key that is written
    in one.
  - On Windows a hook whose `command` is a string and that names no `shell` has a `defaultShell`, `bash` or `powershell`: the one
    that it runs in, which an approval covers too.
  - The `id` of one of your own hooks names it for `enable_hook`.
  - Only a project's hook has its `scripts`: the files in the project that the command names. Its `id` is the hash of
    the hook and of the content of these files. When `scripts` is empty, say so: the approval then covers the command only, and
    a later change to what it runs is not noticed. One without an `id` names too much to check by now, and can't be approved.
- **`enable_hook`.** Turn the hook of your own with this `id` off, or on again, at once: its `status` is `off`, and its entry in
  `~/.pure/config.json` has `"enabled": false`. Another pure that runs already goes on as it was. It is an `error` when the file has
  no such hook any more, and for a project's hook: `revoke_hooks` turns that one off.
- **`save_hook`.** Add a hook to your own `~/.pure/config.json`, or with an `id` put it in the place of that one, whole. It is
  given to the agent with the next task; until then the one that it replaces goes on in a task that runs.
  - `hook` has the `event`, the `matcher`, and the other [fields](hooks.md#format) but `type`: `command`, `shell`, `timeout`,
    `onFailure`, `name`, `enabled`. One that is off stays off when `enabled` is not given.
  - A changed hook has another `id`: go by the reply. When the file no longer has the `id`, it is an `error`, and so it is for a
    hook that could not be used, that is there already, or whose command [bash would read differently](hooks.md#on-windows) on
    Windows. Nothing is saved then.
- **`remove_hook`.** Take a hook of your own out of the file. It does not run any more, at once. Two entries in the file that are the same
  hook have one `id`: `remove_hook` and `enable_hook` count for both, `save_hook` changes the first that is on.
- **`approve_hooks`.** Approve the project's hooks with these ids, as `/hooks approve` does for all of them: they run from now on,
  and at later starts. **An approval lets a repository's program run as you**, so show the user the whole hook, and send only the
  ids of what was shown. All are refused when one of the hooks or its scripts has changed since. After a change of a script, ask for
  `hooks` again and show them again; after a change of `.pure/config.json`, pure has to start again first, and the `error` says so.
  Values come as the files have them, also with control characters and characters that show nothing or turn the direction of
  the text: a client has to make those visible.
- **`revoke_hooks`.** Take approvals back: the project's hooks with these ids do not run any more, here and at later starts, until
  they are approved again. It is how a client turns a project's hook off. After it, `--trust-hooks` holds only for the other
  hooks as they are now: one that is edited later waits for approval. Approvals of this project's hooks that are not listed now, such as
  an earlier version of one, are taken back with them. When two pure change the approvals in the very same moment, one change can be lost: the reply
  says what holds.
- **`mcp`.** The [MCP servers](mcp.md):

  ```json
  {"type":"mcp","file":"/home/me/.pure/mcp.json","version":"c41f…","servers":[{"name":"docs","source":"user","file":"/home/me/.pure/mcp.json","transport":"http","state":"ready","tools":["search"],"declaration":{"url":"https://docs.example.com/mcp"},"envNames":[],"headerNames":["Authorization"]},{"name":"db","source":"project","file":"/home/me/project/.mcp.json","transport":"stdio","state":"pending","tools":[],"id":"9a0c…","declaration":{"command":"node","args":["db.js"],"env":{"MODE":"fast"},"autoApprove":"readOnly","cwd":"/home/me/project"}}],"problems":[]}
  ```

  - `state` is `connecting`, `ready`, `failed`, `disconnected` (its next call connects again), `pending` (waits for approval) or
    `off`. `error` says why it is not connected; marks such as `<args[1]>` or `<headers.Authorization>` stand in it for values of
    the declaration, in the forms that pure knows: a server that writes a key in another way can still repeat it.
  - `tools` has the names that the server gives them; in calls they are `mcp__<server>__<tool>`.
  - `source` is `user` or `project`. A `user` server is in your `mcp.json`, which the reply names as `file`, or in one given with
    `--mcp-config`. Its `declaration` is what that file says, without the values of `env` and `headers`: `envNames` and
    `headerNames` have their names. A key in an argument or a URL is not left out, so do not log it. A server that is `off`, and whose `declaration`
    has no `"enabled":false`, was turned off by the project.
  - Only a project's server has an `id`, the hash of its declaration. Its `declaration` is all of what it runs and with what, as the repository has it, and with `cwd` as the full path that it runs in. A key that stands in
    the file is in it too, so do not log it. A later change to the program itself is not noticed.
    For an HTTP server `host` is where its `url` leads, which can be written to look like another host: show it too. `droppedEnv` names the variables that a project may not set; they do not count.
  - `problems` says what is wrong in the files, such as an entry that can't be used and so is no server here. pure says it on
    stderr too when it starts.
- **`reload_mcp`.** Read the files again and go by them, as `/mcp reload` does. The reply is `mcp`, at once: the servers that start
  are `connecting` in it, and [`mcp_state`](#output) lines tell the rest. What closes, and what goes on, is in
  [MCP servers](mcp.md#changing-servers-while-pure-runs). It changes this process only: send it to each pure that is to know.
- **`save_mcp`.** Add a server to `~/.pure/mcp.json`, or change the one with this `name`. The reply is as for `reload_mcp`.
  - `server` has the fields to change, as in the [file](mcp.md#fields): one that it does not name stays as it is, and
    `null` removes one. `env`, `headers` and `timeouts` are changed by name in the same way, so a client needs no value that it was
    not shown: `{"env":{"API_KEY":"new","OLD":null}}`. A value may name a variable, as in the file: `"${API_KEY}"`.
  - `{"enabled":false}` turns a server off: it closes, and its tools go. `{"enabled":null}` turns it on.
    Either takes `disabled`, `isActive` and `active` out of the entry: other programs' words for the same.
  - `version` is that of the `mcp` line that the client goes by, `null` when there was no file. If the file has another one by
    now, nothing is saved, and the `error` says so: send `reload_mcp`, and show the servers again. Without a `version` the change
    is made to the file as it is.
  - It is an `error`, and nothing is saved, when the file is not valid JSON, when the server could not be used, or when the
    `url` leads to another host and its `headers` are not given again (or `null`): a key does not go to a new address unasked.
  - Only your own file is written. A server from a `--mcp-config` file is an `error`. One that you save with the
    name of a project's counts in its place.
- **`remove_mcp`.** Take a server out of `~/.pure/mcp.json`, also one that `problems` names. If the project declares one with that
  name, it is listed again, and waits for approval if it was not approved. The reply and `version` are as for `save_mcp`.
- **`approve_mcp`.** Approve the project's servers with these ids, as `/mcp approve` does for all of them, and start them. The
  same holds as for `approve_hooks`, with `.mcp.json` as the file, and `reload_mcp` reads it again after a change; `autoApprove` in a declaration lets the server's tools run without asking, so show that too.
  The reply comes when each has connected or failed, and other messages are read meanwhile.
- **`revoke_mcp`.** The same for the project's servers, as `revoke_hooks`: they are closed, and `pending` again. The reply does not
  wait for that. Another pure that runs one goes on, and shows it as `ready`, until it gets a `reload_mcp`.
- **`reconnect_mcp`.** Connect one server again, at once also when it has just failed. The reply is `mcp` too, with the `error` when it failed; it is an `error` line for
  a server that is not there, is off or waits for approval.
- **`agents`.** What a [sub-agent](subagents.md) or a swarm's worker can be, read anew:

  ```json
  {"type":"agents","agents":[{"name":"explore","description":"Reads and searches the code…","source":"built-in","tools":["read","ls","glob","grep"],"model":"openai/gpt-6.3-astra","effort":"low"},{"name":"reviewer","description":"Reviews a change","source":"user","path":"/home/me/.pure/agents/reviewer.md","prompt":"Review the change…","version":"c41f…"}],"problems":[]}
  ```

  - `source` is `built-in`, `user` or `project`; the last two have a `path`. `tools` is left out for the main agent's tools, and
    `model` and `effort` for the session's. They are those in effect: your `agents` setting goes before the agent's file. `effort`
    is the level asked for; the nearest that the model takes is sent.
  - One of your own has its `prompt`, the text after the frontmatter. `version` stands for the file as it is; only an
    agent that has one, in `~/.pure/agents`, can be saved or removed. One in `~/.agents/agents` or in the project is only listed.
  - `problems` says which files were skipped or have something that does not count, and which agent's model can't be used now.
    While `~/.pure/config.json` can't be read, the agents keep the models that it gave them last.
- **`set_agent`.** Give a built-in agent, or one of yours, another `model` (`<provider>/<id>`) or `effort`, in the
  [`agents` setting](subagents.md#agents); `null` takes it back, and the agent's file, or else the session, decides. Give at least one of the
  two; one that is left out stays. It counts from the agent's next start, also in a task that runs. The reply is `agents`. A model
  that can't be used, as its provider has no key, is an `error`, and so is a project's agent, which runs on the session's model.
- **`save_agent`.** Write an agent of yours to `~/.pure/agents/<name>.md`.
  - `agent` is all of it: `name`, `description`, `prompt`, and `tools`, `model` and `effort` when it has them. `name` beside it is
    the present name of the one that it replaces, also when it gets another name. Without it the agent is a new one, and a
    name that is taken is an `error`.
  - The file is written anew: comments in the frontmatter of the old one are gone.
  - What the `agents` setting said of it is dropped: the file has it all now. The model can start a new agent from the next task on.
  - With the `version` from the list, nothing is saved when the file has changed since. Without one it is written over.
- **`remove_agent`.** Delete the file of an agent of yours, and what the `agents` setting says of it. `version` is as for `save_agent`.

### Output

Lines that no request asked for are the envelopes, errors, [`not_saved`](#events), the background commands, and how the MCP servers are:

```json
{"type":"mcp_state","name":"docs","state":"connecting","tools":[]}
{"type":"mcp_state","name":"docs","state":"ready","tools":["search","read"]}
{"type":"mcp_state","name":"db","state":"failed","tools":[],"error":"\"db-server\" is not on PATH (a program in the project needs its path, such as ./db-server)"}
```

There is one for each server right after `ready`, and one whenever its state, its tools or its error change. The fields are those
of the server in [`mcp`](#requests), which has the rest.

A `background_command` line comes when a command goes to the background and when it has ended, also between tasks:

```json
{"type":"background_command","id":"sh-7k2m","command":"npm test","description":"Run the tests","service":false,"startedAt":1798340000000,"file":"/home/me/.pure/command-output/3fa91c07/sh-7k2m.txt"}
{"type":"background_command","id":"sh-7k2m","command":"npm test","description":"Run the tests","service":false,"startedAt":1798340000000,"endedAt":1798340085000,"exitCode":1,"file":"/home/me/.pure/command-output/3fa91c07/sh-7k2m.txt"}
```

`service` says that the command does not end by itself, as a development server. Times are in ms since 1970. `exitCode` is `null` for one
that was stopped. `stoppedBy` is there then: `model`, `user`, `task` (the task or the conversation ended) or `limit` (its time was up).
`file` has all of its output, and is absent when there is no file. A task goes on while such a command runs that is no service, so its `done` comes after them.

Envelopes, as in `--json`, for every task; `{"type":"error","message":"...","retryable":false}` for a failed
task (`retryable` as in `--json`; no `code`, as the process goes on) or a bad input line:

| Message | Cause |
|---|---|
| `invalid JSON` | The line is not JSON |
| `expected a JSON object` | The line is JSON but not an object |
| `prompt needs a non-empty string "content"` | Missing or empty `content` (also for `steer`) |
| `approve needs a string "id"` | Missing `id` |
| `answer needs a string "id"` | Missing `id` |
| `"req" must be a string or a number` | Any other `req`; the message is not carried out |
| `no provider is set up`, with `: ` and the `problem` when there is one | `prompt`, `aside`, `name` or `compact` with no provider to use (see `needsSetup` above) |
| `nothing is running` | `steer`, `approve`, `answer`, `interrupt`, or `aside` with `steer`, with no task running |
| `busy` | `set` with `model` or `effort`, `open`, `reset`, `compact`, `setup` or `remove_provider` while a task runs |
| `bad value for "<field>"` | `save_settings` with a value that the settings file does not take |
| `not approved: ...` | `approve_hooks` or `approve_mcp` for something that has changed since it was listed, or is not there |
| `<type> needs ...`, `no saved session ...` and others | A request that cannot be carried out, and why |
| `unknown type: <type>` | Anything else |

### Approvals

Calls that neither `--allow` nor the [permission mode](#requests) covers become `approval_request` events; `plan` mode
refuses them without one, but for commands that [only read](permissions-and-security.md#permission-modes), which run, and MCP tools that [`askInPlan`](mcp.md#fields) names, which ask. The [protected paths](permissions-and-security.md#protected-paths) ask in the other modes. A [swarm](subagents.md#swarm-mode)
worker's request has `agent` `agent/<worker>`: take the worker's name from there, not from the `id`. The task waits until you
answer with the same `id`. A typical sequence:

```json
{"seq":2,"agent":"agent","time":1796974550863,"event":{"type":"tool_call","id":"call_1_0","name":"shell","input":{"command":"echo hi"}}}
{"seq":3,"agent":"agent","time":1796974550863,"event":{"type":"approval_request","id":"call_1_0","name":"shell","input":{"command":"echo hi"},"permission":"exec","always":"echo …"}}
```

```json
{"type":"approve","id":"call_1_0","allow":true}
```

```json
{"seq":4,"agent":"agent","time":1796974550864,"event":{"type":"approval","id":"call_1_0","allow":true}}
{"seq":5,"agent":"agent","time":1796974551265,"event":{"type":"tool_result","id":"call_1_0","name":"shell","output":"Exit code: 0\n\nstdout:\nhi\r\n","isError":false}}
```

**Always.** `"always":true` in the answer approves this call and those like it, as "Yes, always" in the TUI does. The
`always` of the request is the rule it makes:

| The call | `always` | What is not asked again |
|---|---|---|
| A command of the [list](usage.md#approvals) | Its program and subcommand, and `…`: `git diff …` | The same command with other arguments |
| A chain of commands, in bash | The rule of each, once: `git diff …, echo …, cat …, node --version` | Chains made only of these; those with `…` with other arguments too |
| Any other command | The whole command, which may be long | This command as written |
| An edit or a write (`permission` is `write`) | `accept-edits` | Edits and writes: the mode becomes `accept-edits` |
| Any other tool | The tool's name | Calls of this tool |

```json
{"type":"approve","id":"call_1_0","allow":true,"always":true,"req":7}
```

With a `req` the reply is a `state` line, as the `mode` may have changed; without one there is none. Other calls that
wait and are covered, a sub-agent's or a worker's too, are approved at once. What was allowed holds until the process
ends, also after `open` and `reset`; it is not saved, and `plan` mode refuses such calls, or asks, all the same. A request
without `always` has a `reason`: what a hook or a protected path asks about, those MCP calls of a worker that
ask, and those that `plan` mode lets ask, ask each time. `"always":true` then approves this one call.

### Questions

With the default tool set, `--rpc` gives the model an `ask_user` tool (it is in `ready.tools`). The model uses
it for a choice it can't make alone. Its call becomes a `question_request` with 1-4 questions. Each has a
`question`, a `header` of up to 12 characters, 2-4 `options` of `{label, description?}`, and `multiSelect`
when several may be picked. The task waits for the answer:

```json
{"seq":3,"agent":"agent","time":1796974550863,"event":{"type":"question_request","id":"call_1_0","questions":[{"question":"Which format?","header":"Format","options":[{"label":"JSON (Recommended)"},{"label":"YAML"},{"label":"TOML"}]}]}}
```

```json
{"type":"answer","id":"call_1_0","answers":[["TOML"]]}
```

- **Answers.** Give one list per question, in order. A typed answer goes in as its text.
- **Dismissing.** Leave out `answers` (with an optional `reason`) to dismiss the questions; a malformed
  `answers` counts as a dismissal too. The model is then told to decide itself.
- **Input closed.** Questions still open when stdin closes are dismissed with "The client closed its input."
- **Where the tool exists.** The TUI and runs in a terminal have it too (see [Using the TUI](usage.md#questions)).
  Sub-agents never get it. One-shot runs without a terminal and `--json` don't get it either: their task
  starts with a notice that nobody is watching, so the model picks the reasonable option and says which.

### Checklist

Start with `--checklist` to give the model a tool for the steps of its work, so that the client can show them. The model
is told to call it when a task changes files or takes more than two commands, along with its other calls; how often it
does depends on the model. A `hook` event named `checklist` reminds it: with each message
that finds no open list, once more when it has made three other calls for that message without one, and once when it has made twelve since its last one. Unless the setting `narrate` is `false`, a `hook` event named `speech` reminds it to talk with
the user beside the list: with each prompt, after a first response that has calls and no text, and after four responses in a row without text. A message sent into a running task is reminded of only after such a response, and not at all as a first one when `aside` has answered it. A question of `ask_user` counts as text. No approval is asked, and there is no event of its own: the list is the input of the latest `checklist` call whose `tool_result` has `"isError":false`, always the whole of
it. A call that does not fit the tool, such as one with no steps or with more than 20, changes nothing.

```json
{"seq":3,"agent":"agent","time":1796974550863,"event":{"type":"tool_call","id":"call_1_0","name":"checklist","input":{"steps":[{"text":"Find where the config is read","status":"done"},{"text":"Handle a damaged file","status":"active"},{"text":"Run the tests","status":"pending"}]}}}
```

`status` is `pending`, `active` or `done`. The model is told to leave a step that it did not finish as it is, so a list
can end with steps that are not done. Sub-agents don't get the tool. With the `core` preset or `--tools` the flag has no
effect: `tools` in the `ready` line says whether the tool is there. After a [compaction](slash-commands.md#compact) the model may
not see its last list any more, and starts another.

### Ending

Close stdin to end the session. pure denies pending approvals (reason "The client closed its input."),
lets the running task finish, denies any approval it asks for after that and stops it, saves the session
if there is one, and exits with status 0. A tool of [`askInPlan`](mcp.md#fields) asks in `plan` mode too, so there it also stops
the task, where the call of any other tool is only refused.

Slash commands do not exist in RPC mode; [requests](#requests) do what some of them do. Only `/skill:<name> [text]` works, in a
`prompt`, a `steer` and an `aside` with `steer`: it goes with the [skill's](skills.md) instructions. For a skill that is not there the reply is an `error`,
and nothing is sent. The answer at once to such an `aside` is given without the instructions: the task gets them.

### A minimal client

```js
// rpc-client.mjs: node rpc-client.mjs "task"
import { spawn } from "node:child_process";
import readline from "node:readline";

const pure = spawn("pure", ["--rpc"], { stdio: ["pipe", "pipe", "inherit"], shell: process.platform === "win32" });
const send = (msg) => pure.stdin.write(JSON.stringify(msg) + "\n");

for await (const line of readline.createInterface({ input: pure.stdout })) {
  const msg = JSON.parse(line);
  const event = msg.event ?? msg;
  if (event.type === "ready") send({ type: "prompt", content: process.argv[2] });
  if (event.type === "text") process.stdout.write(event.delta);
  if (event.type === "approval_request") send({ type: "approve", id: event.id, allow: event.permission === "write" });
  if (event.type === "done" || event.type === "error") pure.stdin.end();
}
```

This client allows edits, denies commands and ends after one task.
