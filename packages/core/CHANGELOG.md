# Changelog

All notable changes to `@pure-agent/core` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `BackgroundCommands`: shell tools whose commands may go on beside the agent's turns. The model is told when one ends, and a
  command that takes longer than its call waits goes on instead of being killed. The call that starts a service gives what it prints first.
- `ToolContext.holdRest()`: a tool that returns before its work is done keeps the later calls of the same turn that may change something from
  running. A shell command that goes to the background without the model having asked for it does so.
- `Agent.end()` takes notices for the log.
- The event `waiting`: the model has ended its turn, and the run only waits for its background work.
- `keep` in an `interrupt`: only the run stops, and what goes on in the background reports to the next one.
- `Background.steered()`, which may be left out: the run was sent a message. `BackgroundCommands` lets go of what its calls wait for
  then, and its `progress()` says how far the commands are, for `Agent.aside`.
- `foregroundTools()`: the same tools for a sub-agent or a fork, which has no background commands.
- `joinBackgrounds()`: several kinds of background work as one.
- `Background.remind()`, which may be left out: what the model is told after a compaction about the work that is going on.
- The live event `call_writing` of `@pure-agent/ai`, for display: what a tool call is given, while the model still writes it.
- The live event `call_written` of `@pure-agent/ai`, for display: nothing runs before the reply is complete.
- The `shell` tool takes `description`: what the command is for, in a few words, for the user to read. It is optional and changes
  nothing about how the command runs.
- `unread` in the live event `subagent_end`: what the user wrote to a worker of a swarm that it ended without reading, and that nobody else gets.
- The live event `subagent_queued`: an agent of a swarm waits to start. `subagent_start` may say in `after` whose work it builds on.
- An `InstructionFile` may have the `kind` `memory`: it goes to the model after the instructions, as notes and not as orders.
- When instruction files are only deleted, the notice to the model no longer begins with "Instruction files changed".
- A `Hook` may have `active()`: whether it counts now, asked before its matcher is looked at.
- `DeferredTools.unavailable()`: sources that give no tools now, and why. `tool_search` names them when it does not find a tool.
- `findProgram` and `resolveProgram`: the program that a name stands for on PATH. `pathOnlyEnv`: an environment in which
  Windows looks names up on PATH only.
- A `steer` input may say who wrote it, as `by`; its `user` event has the same.
- `subagent_start` events have a `role`: the name of the tool that `asTool()` made. They may have a `title`: a few words on the
  task, from who started it.
- `Executor.lock`, which an executor may leave out: `edit` and `write` hold a file with it while they change it.
- `asTool()` takes a `count`, which numbers the runs of several tools that share a name.
- `AgentOptions.background`: work that goes on beside the agent's turns, such as workers in other processes. Its
  reports reach the model as notices, and a run whose model has ended its turn waits for the next one, or for a
  steer, while any of it is going. A run that ends for another reason stops the work; its result
  counts the work's usage. A run that ends with an error has no usage, as before.
- `LocalExecutor` options take `shell`, a path to bash or PowerShell; `findShell()` and `executor.shellPath`
  say which one runs.
- `beforeTools`, an option of `stream()` and `run()`: awaited each time tools are about to run, with the calls approved and in
  the log, so that an app can save it before anything is changed: once for tools that run together, and for each one of those
  that run in turn.
- A `Tool` with `permission: "read"` may have `mayChange`: a call may change something, though nobody has to approve it. Such
  calls run one at a time.
- `AgentOptions.cacheKey`, put on every request: by default a random key per agent, kept by `fork()`,
  `continueWith()` and sub-agents, which share the conversation's prefix.
- `usageOf`, `spentBy`, `addUsage` and `emptyUsage`: the tokens of a response or an event, and their sum.
- The log keeps which provider and model used tokens, and when: `model_response` events have `provider` and `time`;
  `compaction` events and the `children` of a result have `provider`, `model` and `time` (`UsageOrigin`). Older logs lack them.

### Changed

- `Background.stop()` is told whether the user interrupted the run, and `take()` is asked until it has nothing more, up to
  50 times before a turn. It was asked once.
- What came in from background work is given to the model before a `steer` that waits with it, and no longer after it.
- `onOutput` of `LocalExecutor.exec()` also gets the line that says that a background process is still running.
- `maxTurns` has no default: a run has no limit of turns unless one is set. It was 100. With `limitNotices` the model is told only of limits that are set. A run fails after 20 `pause_turn` answers in a row.
- `UserPromptSubmit` hooks also run for a `steer`, with `steer: true` in their input and in the `hook` event; its `id` is `steer:<n>`. A command hook gets `steer` on stdin too. One that refuses leaves the message out, and
  the run goes on.
- Neighbouring calls of `read` tools, sub-agents included, run in parallel also when another call of the same turn is a `write` or
  `exec`. Before, one such call made all of them run in turn.
- On Windows the string command of a `commandHook()` runs in the bash that `findShell()` finds, as shell commands do, and in
  PowerShell only where there is none or with `shell: "powershell"`. `sh` and `bash` are that bash too. In bash a path with
  backslashes needs quotes or `/`, `$env:NAME` is `$NAME`, `cmd /c` is `cmd //c`, and there is no `$input`: without `shell`, a
  command that has one of these fails with a message instead of running, and one that bash cannot read is a failure, not a
  refusal. A variable without a value fails such a command too (`set -u`), also in a pipe or `$(...)`: `${NAME:-}`, or
  `shell: "bash"`, goes on without one. So does a command that bash does not find, unless there is a `||`. What the hook refused
  before that holds. It also fails when it ends with 0 and wrote more than 1 MB to stderr. `hookProblem()` tells of the
  first four and of the usual commands and parameters of PowerShell beforehand, and `defaultHookShell()` which shell it
  is.
- The failure of a command hook quotes up to 500 characters of its stderr, not only the first line.
- **Breaking:** `globToRegExp` is gone. `globMatcher(glob)` gives a function that matches many paths, and `matchesGlob` stays.
- Programs are looked up on PATH only, in its absolute entries: the program of a `commandHook()` list, the shells, and what
  `LocalExecutor` uses to stop a command. One in the working directory needs its path (`./tool`). On Windows, a `cmd.exe`
  that a hook starts looks names up the same way.
- Every tool call has an id that no other call of its conversation had, also before a reset or a compaction. An id that a
  model API sends again, or that is not made of letters, digits, `_` and `-`, is replaced (`call_3_0`) before the response
  goes into the log.
- The tool calls of each sub-agent, and of any run with a `path`, have ids of their own in events, `canUseTool`, hooks and
  the result's `denied` (`#2#call_1_0`): some model APIs number the calls of each conversation alike. The log and what the
  model gets do not have the `#2#`.
- A run with `limitNotices` stops its background work before its last turn, which then has the reports that came in time, and
  is told when some work had not stopped. Before, the work was stopped after it. `Background.active` says whether there is any.
- After a compaction, the quotes of the user's messages leave out notices that came with a message.
- A turn whose stream broke off is sent again up to ten times, waiting half a second at first and up to ten seconds
  between tries, instead of twice with no wait. A stream that stalled or a request that got no answer is still sent
  twice more.
- On Windows, shell commands run in Git for Windows' bash, as pi does (else a bash on PATH, then Windows
  PowerShell as before). The system prompt names the shell found.
- `edit` takes `{ path, edits: [{ old_text, new_text, replace_all? }] }`: several replacements in one file in one
  call, each matched against the file as it was before the call, applied together or not at all; overlapping ones are
  refused. An error names the replacement (`edits[1].old_text not found`). A call in the old flat form
  (`old_text`, `new_text`) now fails input validation; `edit.run` itself still takes it. `editsOf(input)` reads
  both forms. Measured on seven real fixes with the same model, pure took 49 turns that only continued the previous
  turn's single edit of the same file; pi, whose edit takes several replacements, took 1.

### Fixed

- With an output schema, an answer without calls that ends at the context window is compacted before the next request.
- A `steer` that comes in the last turn that `maxTurns` allows is not taken, as nothing would answer it. It was logged as if it were.
- Two agents in different processes that `edit` one file at the same time no longer write over each other's change: the second
  waits, and goes by the file as it is then.
- A lasting failure is no longer retried by the provider and by the agent loop on top: the provider's retries
  (`ProviderError.retries`, `timeouts`) count towards the loop's ten. A connection that keeps dropping takes 11 requests instead of
  44, and an endpoint that never answers 3 instead of 12, each of which waits a minute or two.
- On Windows, Git's bash gets a command as it is written. One of more than about 8,000 characters was cut without an error,
  such as a long here-document; two backslashes became one; of `ls` and `pwd` on two lines, only `ls` ran.
- Tool outputs, summaries and other texts that are cut to a length no longer end or start with half a character.
- A command that prints without end no longer crashes the process. `LocalExecutor` keeps the first and last five million
  characters of each output, and `ExecResult.printed` says how many there were. The `tool_output` events of one call stop after
  a million characters.
- A command that leaves a process in the background (`server &`) returns once it has ended and its output has been quiet for 1.5
  seconds, or 10 seconds after its end, or at its timeout if that comes first. The process goes on, and no longer ends at its
  next line of output: that is read and dropped while this process runs. An interrupt before that closes its output.
- `edit` in a file that mixes CRLF and LF: a snippet matches whichever ending its lines have, each replaced line keeps
  its own, and an added line ends as the one before it. Before, a snippet from an LF part was not found, or came back
  with CRLF. `edit` no longer changes line endings: new text sent with CRLF gets the file's, and an edit that would
  change nothing else is an error.
- On Windows, a timeout or an interrupt also ends what a script under Git Bash started, such as the server behind
  `npm run dev`: before, it went on and held its port. The result comes once everything is ended, and so does the end of a
  run whose command hook was stopped.
- An agent from `continueWith()` no longer runs `SessionStart` hooks once the session has started, as it is the same
  conversation.
- `write` over a file whose lines all end in CRLF keeps CRLF, and its result says so. It turned them into LF, and a diff then
  showed every line as changed.
- Once a run is interrupted, no hook starts any more. Before, a hook after a tool call (`PostToolUse`,
  `PostToolUseFailure`) or a compaction still started, was not told of the interrupt, and held the run up until it
  ended or timed out.
- When a run is interrupted before any `SessionStart` hook gave context, these hooks run again with the next run. Before,
  the session went on without their context.
- The text of an answer that an interrupt or the timeout cuts off stays in the conversation, as a `partial_response` event, and a
  notice tells the model. The model did not know what the user had read.
- A command hook that is still running when a run is interrupted is stopped with everything it started also when the
  process exits right after. On Windows the programs it had started could stay behind.
- `Agent.reset()` also clears the cached context size and the history of automatic compaction. Before, the next
  conversation could start with the old size, which cut its output cap or compacted it at once, or with automatic
  compaction still stopped (#246).
- In a glob, a comma outside braces is part of a name or separates whole patterns: `a,b.txt` found everything that starts
  with `a`. And `{` without its `}` is a plain character; it was an error.
- A glob with many stars is matched in a time that grows with its length and the path's; it could take minutes. One
  over 2,000 characters is an error, and an interrupt ends `glob` and `grep` also in a folder with very many files.
- A call whose arguments are not valid JSON is answered with that and where the JSON breaks, instead of `input.path is required`.
- Windows: a path in Git Bash's form (`/c/work/a.txt`), as `pwd` prints it there, is still refused by the file tools, but the
  error names the path to use.

## [0.1.0] - 2026-12-17

### Added

- `Agent.continueWith(overrides)`: the same conversation on another model, effort or set of tools, keeping the
  output schema and the notices not yet sent, which `fork({ log })` drops.
- Live tool output: `ToolContext.output(text)` sends `tool_output` live events (`id`, `delta`) while a call runs,
  for display only. `Executor.exec` takes `onOutput`, and the shell tool streams stdout and stderr through it.
- `ToolContext.ask(questions)` and `AgentOptions.askUser`: a tool can ask the user. The answerer replies
  in-process or returns "client": then a `question_request` event goes out (id: the call's, `#2` for a second
  ask) and an `answer` input replies; no `answers` is a dismissal, as is a malformed answer. Sub-agents can't
  ask; nothing new is logged (the tool result holds the answer).
- `Agent.aside(content, {signal, onText})`: a side question on the conversation so far, sent exactly as the
  next turn would be so it reads the warm cache. Nothing is logged and no tool runs; it may be asked mid-run,
  where calls still without a result get a placeholder one.
- `RunResult.denied`: the calls the permission check refused in the run.
- `output: { schema, retries? }`: a `structured_output` tool; the run ends with `RunResult.structured` when the
  model calls it on its own with a valid input. Invalid input goes back as an error (2 retries by default); a
  turn in text gets one reminder; then stop reason `output_invalid`. `checkSchema()` refuses keywords
  `validate()` does not check; `validate()` now also checks `additionalProperties`, `anyOf`, `const`,
  `minItems`, `maxItems` and `null`. A fork answers in text.
- `timeout` (ms per run; stop reason `timeout`) and `limitNotices`: the model is told its turn and time limits at
  the start of a run, and at the limit (the last turn, or 90% of the timeout) gets one turn with tool choice
  `none` and the same tool list, to say what was done and what remains.
- Every tool result fires one Post hook: a call that never ran (invalid input, unknown tool, cut-off input,
  refused by a hook, denied) fires `PostToolUseFailure` with `refused`. Tool hooks may return `stop`: the run
  ends (`blocked`) once the current calls have their results, without refusing a call. `commandHook` maps
  Claude Code's `continue: false` to it on tool events, as Claude Code documents.
- `appendSystem`: text at the very end of the system prompt, after instructions, skills and the catalog.
- A `canUseTool` gate may answer `{ deny: "reason" }`: the call is denied and the reason is its tool result.
- Automatic compaction: before a request past the window less `reserveTokens`, when the window is known
  (`compaction.auto`, default on). It fails open, must land at most 80% of the threshold, stops after three
  failures in a row (`compaction_paused` `breaker`) or three compactions within three turns (`refill`).
  `agent.contextUsage()`: the last response's input tokens plus an estimate of what came since.
- `compaction.contextWindow` may be a function, asked at each request: an app may learn the window later.
- The agent loop: `Agent` with `run`, `stream`, `fork`, `asTool` and `reset`; runs as event streams that take
  `steer`, `approve` and `interrupt` inputs; an append-only log that `fold` turns back into messages (#1).
- Built-in tools `read`, `write`, `edit`, `shell`, `ls`, `glob`, `grep`, with JSON Schema validation of
  their input (#1).
- `LocalExecutor`: tools act in one directory on this machine (#1).
- Permission gates: `canUseTool` as a function or `"ask"` (approval_request events) (#1).
- The `provider` option: the loop talks to any `Provider` from `@pure-agent/ai` (#28, #30, #31).
- Notices: `agent.notice()` and a `notice` input add context for the model's next turn as a logged `notice`
  event, appended to the last user message, so the request prefix stays byte-stable; a test holds every request
  to that.
- Tools may return text and image blocks (`ToolOutput`); `outputText` shows one as text.
- Hooks: `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `PostToolUseFailure`, `Stop` and
  `SessionEnd` (`agent.end()`). They may refuse, rewrite, ask or add context, never approve; refusing hooks
  run in order, a failure is logged and ignored unless `onFailure: "block"`, Stop keeps a run going at most 8
  times in a row. Sub-agents inherit them; replays apply the logged effects. `commandHook()` runs Claude
  Code-style hook commands. New: the `hook` log event, the `blocked` stop reason, `opts.ask` for gates.
- Instruction files: the `instructions` option and `agentsMd()`. `AGENTS.md` files are frozen into the system
  prompt at the first run; edits arrive as notices; an `instructions` log event records each read. `end()`
  also runs for an agent built from a log.
- Skills: the `skills` option, a `skill` tool, `formatSkills()` for the system prompt's listing within a budget,
  and `setSkills()`, which announces changes as a notice.
- Sub-agent limits: `maxDepth` (1), `maxConcurrent` (4), `maxResultChars` (32,000); `Tool.spawns`, `ToolContext.depth`;
  usage rolled up into `RunResult.usage` and `children`; `subagent_start`/`subagent_end` events. A sub-agent that
  stops early is now an error result.
- Deferred tools: the `deferred` option (`DeferredTools`) adds `tool_search` and `tool_call`. The tools' names
  are listed at the end of the system prompt at the first model turn, and later changes arrive as notices
  (a `catalog` log event records each). A `tool_call` is validated, hooked, approved and logged as a call of
  the tool it names.
- Compaction: a request too large for the context window is compacted once and retried; `agent.compact()`
  compacts on request. The summary request shares the last request's prefix, with a text-only fallback; the new
  epoch quotes the user's messages, re-attaches loaded skills, re-reads instruction files and re-renders the
  skills listing. A `compaction` log event starts the epoch in `fold()`, and resume and replay restore it.
  `PreCompact` and `PostCompact` hook events; `SessionStart` source `compact`. With `compaction.contextWindow`,
  each request's output cap is clamped to fit. A response cut at the context window never runs its last tool call.

### Changed

- Retries are durable: a `retry` log event (`reason`, `time`) for each request sent again, the provider's own
  retries included. A run that fails ends its part of the log with a `failure` event (`message`, `retryable`,
  `time`) in place of `done`; `run.result` still rejects. Neither reaches the model (`fold` skips them), and a
  replay adds neither. A saved log now shows why a turn took long and where a task failed.
- The default system prompt drops "Work until the task is done, and verify your work when you can." and keeps
  "Be concise.": it was coaching, not a fact the model needs.
- Model providers, message types and the model catalog moved to `@pure-agent/ai`; core re-exports only
  `DEFAULT_MODEL` (#72, #74).
- Tool descriptions state their limits: `shell` its timeout, empty stdin and output caps; `read` and `ls` the
  30,000-character cap; `grep` and `glob` their match caps and the directories they do not enter.
- `grep` accepts a file as `path`, and a path that does not exist is an error instead of "No matches.".
- `walk()` takes an optional `WalkSkips` that counts the directories it could not list, links it did not follow
  because they lead outside, and directories past the depth limit.

### Fixed

- A sub-agent whose run fails (a provider error) still ends with `subagent_end`, now with `stopReason: "error"`
  and `error`; it is listed in the caller's `children`, and the tokens it spent before failing are in the
  caller's `usage` (#147). `ChildStop` is `StopReason | "error"`.
- The output cap counts the request as `contextUsage()` does: the size the provider last reported plus an
  estimate of what came after, with the 15% error margin on the estimated part only. It used to estimate the whole
  request, so near the compaction threshold the margin took most of the reserve: on a 200,000 window, the reply
  had about 4,500 tokens at 170,000 and now has about 25,900. `outputCap()` takes the estimated part as a fourth
  argument.
- Tool call IDs advance across compactions, and replay matches results and hooks to the original model turn (#145).
- After a compaction, the kept turns go back without their thinking: it was written under the history the summary
  replaced, and models with preserved thinking (Claude Opus 5.5) can refuse the request for it. A turn that was only
  thinking becomes "(no output)"; the log keeps everything.
- Nothing is cut or skipped without a word: `grep` ends with a line counting the binary, oversized and
  unreadable files and the directories it skipped, the lines it cut at 300 characters, and whether it stopped at
  200 matches; `glob` says when it stopped at 500 paths; both say when an interrupt left them partial. After a
  compaction, user messages past the quote budget are counted, and PreCompact hook instructions past 10,000
  characters are cut with a marker instead of silently. A skill description cut in the listing ends in "…".
- Replaying a compacted log keeps the right prompt or model turn even when approvals or notices are omitted (#151).
- Output caps respect `maxTokens` below 1,024, and fallback summaries account for the prompt size and context window.
- Interrupting a run cancels queued tools and skips approval requests from gates that finish after the interrupt.
- Files that are not UTF-8 are refused instead of being rewritten with replacement characters (#9).
- `read` no longer reports a phantom last line; directory errors are clear; `grep` handles BOM files (#11).
- A shell command that times out is stopped with its whole process tree (#8).
- Sub-agent tool calls pass the calling agent's gate as well as their own (#14).
- Symlinks and junctions can no longer lead file tools outside the working directory (#13).
- `read`, `write` and `grep` agree on lines, BOM and end of file (#16).
- Shell commands no longer inherit credential-like environment variables; PowerShell exit codes are kept;
  directory links are handled (#17).
- Reading a FIFO no longer hangs `grep` (#24).
- A fork with its own client or compat setting builds its own provider (#33).
- Shell and command-hook output keeps multi-byte UTF-8 characters that arrive split across two reads (#116).
- Schema validation enforces object and array constraints without an explicit `type` and ignores object key order in `const` and `enum` (#160).
