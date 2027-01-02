# @pure-agent/core

The agent of Pure Agent Core: one loop that asks a model for a turn, runs the tools it calls, records
everything in an append-only log, and repeats until the model stops. Around the loop: built-in tools for
files and the shell, permission gates for anything that writes or runs, and an `Executor` port that decides
where tools act.

It knows nothing about terminals, settings files or which provider a user picked. Models come from
[`@pure-agent/ai`](../ai); Pure Code ([`@pure-agent/code`](../code)) is one front end on top.

## Install

Not on npm yet. Build the repository (see the [root README](../../README.md#install)), then import
`@pure-agent/core` from inside the workspace. Node.js 20 or later.

## Example

A read-only agent on OpenAI, in the current directory:

```ts
import { createProvider } from "@pure-agent/ai";
import { Agent, readOnlyTools } from "@pure-agent/core";

const agent = new Agent({
  provider: createProvider("openai", process.env), // needs OPENAI_API_KEY
  model: "gpt-6.3-astra",
  effort: "low",
  cwd: process.cwd(),
  tools: readOnlyTools, // read, ls, glob, grep
});

const result = await agent.run("How many .mjs files are in this directory? Answer with a number.", {
  onEvent: ({ event }) => event.type === "tool_call" && console.log(`> ${event.name} ${JSON.stringify(event.input)}`),
});
console.log(result.result, `(${result.stopReason}, ${result.turns} turns)`);
```

```
> ls {}
4 (end_turn, 2 turns)
```

Without `provider`, the agent uses Anthropic (`ANTHROPIC_API_KEY` or an `ant auth login` profile) and
`claude-opus-5-5`.

### Approvals

By default every tool call runs. With `canUseTool: "ask"`, each `write` or `exec` call becomes an
`approval_request` event, and the run waits for an answer:

```ts
const agent = new Agent({ provider: createProvider("openai", process.env), model: "gpt-6.3-astra", canUseTool: "ask" });

const run = agent.stream("Create hello.txt containing the word hi, then say done.");
for await (const { event } of run) {
  if (event.type === "text") process.stdout.write(event.delta);
  if (event.type === "approval_request") run.send({ type: "approve", id: event.id, allow: event.permission === "write" });
}
console.log((await run.result).stopReason);
```

`canUseTool` may also be a function `(call, tool, signal, opts) => boolean | "ask"` (or a promise of one).

Every call has an id that no other call of the conversation had: one that a model API sends twice is replaced. The calls of
each sub-agent have ids of their own in events, `canUseTool` and hooks, such as `#2#call_1_0`. Take an id as it comes, and
answer with the same one.

### Hooks

Hooks run at fixed points of a session and may refuse, rewrite, ask or add context. They never approve:
policy that must hold belongs in `canUseTool`, which denies when it throws.

```ts
const agent = new Agent({
  hooks: [
    { event: "PreToolUse", matcher: "read|grep", run: ({ call }) => (/\.env/.test(JSON.stringify(call?.input)) ? { block: "secrets stay out" } : undefined) },
    { event: "PostToolUse", matcher: "edit|write", run: commandHook({ command: "npm run lint --silent" }) },
    { event: "Stop", run: commandHook({ command: ["node", "scripts/tests-pass.mjs"] }), onFailure: "block" },
  ],
});
```

| Event | When | A hook may |
|---|---|---|
| `SessionStart` | Before the first prompt of a session (`source`: `startup` or `resume`) | add context |
| `UserPromptSubmit` | Before a prompt reaches the model, also a `steer` (`steer: true`) | refuse it (nothing logged but the hook; the run ends `blocked`, or goes on without the `steer`), add context |
| `PreToolUse` | After the input is validated, before approval; for every tool, `read` ones too | refuse, rewrite the input (validated again), `ask`, add context |
| `PostToolUse`, `PostToolUseFailure` | After a call ran, by whether it failed | add context |
| `Stop` | When the model ends its turn | `block`: keep going, with the reason as the next input; 8 times in a row at most (`stopHookCap`) |
| `SessionEnd` | On `agent.end(reason)` | observe; 1.5 s for all of them |

- Hooks for one event that may refuse (prompt, tool, stop) run in order, each on the input as rewritten so far, and
  the first refusal ends the chain. The others run together.
- `ask` sends the call through `canUseTool` with `opts.ask` set, read calls too; with no gate it is refused.
- Context reaches the model as a `<notice source="hook">` block before its next turn, cut at 10,000 characters.
- A hook that throws, times out (`timeout`, seconds, default 60, at most 600) or returns something else is
  logged and ignored; with `onFailure: "block"` it refuses instead.
- Once a run is interrupted no hook starts, except `SessionEnd` when the session ends. One that is running gets its
  signal aborted; the command of a command hook is killed, with everything it has running. When none of the
  `SessionStart` hooks had given context by then, they run again with the next run.
- What a hook did is logged as a `hook` event. A replay applies those and runs no hook.
- Sub-agents run through `asTool()` run their callers' hooks too; `agent` in the input is their path. Session
  and prompt hooks fire for the top-level agent only.
- `commandHook({ command })` runs a program that speaks Claude Code's hook protocol: JSON on stdin with pure's
  tool names, exit code 2 to refuse, or JSON on stdout (`permissionDecision` `deny`/`ask`, `updatedInput`,
  `additionalContext`, `decision: "block"`). `allow` is read as no opinion. A Stop in a sub-agent is sent as
  `SubagentStop`.

### Instruction files

`instructions: agentsMd()` gives the agent a project's `AGENTS.md` files: from the working directory up to the
repository root (`CLAUDE.md` where a directory has no `AGENTS.md`), and the user's own file (`home`), in a
32 KiB budget. They are read at the first run into the end of the system prompt and stay there, so the request
prefix never changes; a file edited later is sent as an `instructions` notice at the next run, and a resumed
log keeps its snapshot. Each read is an `instructions` log event. Any `InstructionLoader` works:
`(executor, signal) => Promise<{ files, skipped }>`. A file with `kind: "memory"` is given after the others in a section of its
own, as notes from earlier that may be out of date, not as orders.

### Skills

`skills: [{ name, description, dir }]` lists skills at the end of the system prompt (names always, descriptions
whole while they fit `skillBudgetTokens`) and adds a `skill` tool that returns a skill's `SKILL.md` body, its
directory and its first files. `modelInvocable: false` keeps one out. `setSkills()` changes the set later: the
listing stays, and the model gets a notice of what was added, changed or removed. Finding skills on disk is
the app's job.

### Deferred tools

Some tools are too many to declare in every request: an MCP server can bring dozens. Pass them as
`deferred: { list(), get(name), instructions?(), unavailable?() }` and the agent adds two tools. `tool_search` returns the
schemas of the tools the model names (`"select:a,b"`) or that match its keywords; `tool_call` runs one with
`{ name, arguments }`. The names, with short descriptions, are listed at the end of the system prompt at the
first model turn; tools added or removed later reach the model as a notice before its next turn, so the request
prefix never changes. A `tool_call` is validated against the named tool's schema, and hooks, approval and the
log see that tool and its arguments, as if it were declared. Connecting to servers is the app's job.

### Background commands

By default `shell` waits for its command and kills it when its time is up. `BackgroundCommands` lets commands go on beside the
agent's turns:

```ts
const commands = new BackgroundCommands({ dir: () => outputFolder });
const agent = new Agent({ tools: [read, write, edit, ...commands.tools], background: commands });
```

- `commands.tools` has a `shell` that takes `background` and `service`, `shell_output` (the state, and what is new in the output;
  it waits up to 60 seconds for the end first) and `shell_stop`.
- A command that has not ended after `timeout_seconds` (120) goes on in the background instead of being killed. The later calls of the same turn
  that may change something do not run then, as they were written for after it: a tool of yours that returns early can ask for the same with `ToolContext.holdRest(why)`.
- When one ends, the model gets a notice: how it ended, how long it took, and the last 20 lines it printed. A run whose model has
  ended its turn waits for that. No notice comes for an end that `shell_output` or `shell_stop` has already shown.
- The call that starts a `service` gives its first output: it waits until the service has printed something and then nothing for 1.5
  seconds, or has ended, for 10 seconds at most (`startMs`).
- A `service` does not end by itself: no run waits for it, and it goes on after the run. An interrupt, `stopCommand(id)` and
  `close()` stop it.
- At most 8 can be started at once. One that is no service is stopped after an hour, or after its `timeout_seconds`.
- All of the output, up to 50 million characters for each command, is in a file in `dir`. Without `dir` there are no files.
- `list()` and `onChange` are for showing them, and `moveAll()` sends the commands that calls are waiting for, which `waited()` lists, to the background.
- When the run is sent a message, a command that a call waits for goes to the background after 3 seconds, so that the model reads the
  message soon and the command goes on. A look is answered at once.
- `run.send({ type: "interrupt", keep: true })` stops the run and no command: one that a call waits for goes to the background too. The
  next run hears of their ends.
- After a compaction the model is told again what is running.
- A sub-agent's commands run to their end, or are killed when their time is up, and it can't look at the others. A fork does not
  get the parent's `background`, and can start none in the background. Give both `foregroundTools(tools)`, which has the plain `shell` in place of these three. A tool that you wrapped is not
  replaced: wrap what it returns.
- A `PostToolUse` hook sees the result of the call, not what a command prints after it went to the background. The end runs no hook.
- An executor has to end the command itself, and what it started, when `signal` aborts. One that does not call `onOutput` shows the
  output only at the end.
- Call `close()` when the conversation is over: until then a service keeps the process running. After it no command starts, until `reopen()`. Give what it returns to `agent.end(reason, ends)`, so that the log
  says how they ended. For a conversation that goes on from a saved log, `cutOff(log)` is a notice that names the commands whose end nobody knows, as when the process was killed.
- `endWithin(ms)` leaves those that run that much time, and gives each later one as much, for an app whose user may have gone.
- `joinBackgrounds(commands, other)` makes one `background` of several.

### Compaction

When a request does not fit the model's context window, the provider throws `ContextOverflowError` and the agent
compacts the conversation once and sends the turn again; a second overflow fails the run. `agent.compact({
instructions })` does the same on request. A compaction summarizes everything before a cut point, with the
request the model last saw plus one instruction, so the prompt cache holds; a text-only fallback with long
outputs clipped runs when that fails. The new epoch opens with the summary, the user's earlier messages quoted
word for word, and skill bodies loaded before the cut, followed by the most recent part of the conversation kept
as it was. Instruction files are read again, the skills listing is rendered again, and `SessionStart` hooks run
with source `compact`. `PreCompact` hooks may add instructions for the summary or refuse; `PostCompact` hooks
see the summary. The log keeps every event: `fold()` builds the conversation from the last `compaction` event,
and resume and replay restore the epoch without a model call.

```ts
const agent = new Agent({ compaction: { contextWindow: 200_000 } }); // also clamps each request's output cap to fit
await agent.compact({ instructions: "keep the failing test names" });
```

### Sub-agents

`asTool()` runs a fresh fork of the agent per call, under the caller's gates and hooks. The tree has limits,
set on the top-level agent:
- **Depth:** `maxDepth` (default 1). An agent at the limit gets no tool marked `spawns`, and a call to one is
  refused.
- **Concurrency:** `maxConcurrent` (default 4) of the top level's sub-agents run at once; the rest wait.
- **Result:** a sub-agent that stops before `end_turn` is an error result with the reason first; no text gets a
  short summary; an answer over `maxResultChars` keeps its end.
- **Usage:** a sub-agent's usage is added to the caller's `RunResult.usage` and listed in `children`, with its provider, its
  model and the time it ended.
- **Events:** `subagent_start` and `subagent_end` bracket its events, also when the sub-agent's run fails (`stopReason: "error"`, with `error` and the usage it had). `ToolContext.depth` says how deep a call is.
- **Live output:** a tool calls `ToolContext.output(text)` to show what it is producing while it runs; it goes out as `tool_output` live events (never to the model or the log). The shell tool streams stdout and stderr this way, through `Executor.exec`'s `onOutput`. The events of one call stop, and say so, after 1,000,000 characters.

### A tool of your own

```ts
import { Agent, coreTools, ToolError, type Tool } from "@pure-agent/core";

const now: Tool<{ zone?: string }> = {
  name: "now",
  description: "The current date and time, in ISO 8601.",
  permission: "read",
  inputSchema: { type: "object", properties: { zone: { type: "string", description: "IANA time zone" } } },
  async run({ zone }) {
    try {
      return new Date().toLocaleString("sv-SE", { timeZone: zone ?? "UTC" });
    } catch {
      throw new ToolError(`unknown time zone: ${zone}`);
    }
  },
};

const agent = new Agent({ tools: [...coreTools, now] });
```

The input is validated against `inputSchema` before `run` is called. A `ToolError` goes back to the model as
an error result; any other exception is a bug.

## API

### Agent

| Member | What it does |
|---|---|
| `new Agent(options)` | See the options below |
| `run(input, { onEvent?, signal?, beforeTools? })` | Run a task to the end; resolves with `{ result, stopReason, turns, usage }` |
| `stream(input, { signal?, beforeTools? })` | Start a task; returns a `Run`: an async iterable of envelopes, plus `send(input)` and `result`. `beforeTools(tools)` is awaited each time tools are about to run, once the calls of the answer are checked and approved, for example to save the log first: once for tools that run together, and for each one of those that run in turn. When it throws, none of the rest runs and the run fails. It is not called for a sub-agent's tools |
| `fork(overrides)` | A new agent with the same options, the same executor and provider, and an empty log; pass `log` to carry a conversation over. It answers in text: the output schema is not inherited |
| `continueWith(overrides)` | The same conversation on a new configuration (model, effort, tools) for the next task: a fork with this log and output schema that takes over the notices not yet sent. A session that has started does not start again: no `SessionStart` hook runs, new ones included |
| `asTool({ name, description, count? })` | This agent as a tool another agent can call (a sub-agent); its permission is the highest of its tools. `count` gives the number of a run for its path, when several tools share a name |
| `notice(text, source?)` | Add context for the model's next turn without touching what was already sent (see below) |
| `end(reason?, last?)` | End the session: log the notices in `last` and run `SessionEnd` hooks |
| `compact({ instructions?, signal? })` | Summarize the conversation and start a new epoch; resolves with the `compaction` record, throws when it fails |
| `reset()` | Clear the conversation |
| `log`, `history` | The append-only log, and the messages the model sees (`fold(log)`) |
| `model`, `tools`, `executor`, `provider`, `name` | What the agent was built with |

| Option | Default |
|---|---|
| `provider` | An `AnthropicProvider` (with `client` and `compat` if given) |
| `model` | `claude-opus-5-5` |
| `effort` | `high` |
| `system` | `defaultSystemPrompt(executor)`: working directory, platform and shell |
| `tools` | `coreTools`: `read`, `write`, `edit`, `shell` |
| `executor` / `cwd` | A `LocalExecutor` at `cwd` (default `process.cwd()`) |
| `canUseTool` | Allow every call; `"ask"` or a function to gate `write` and `exec` calls |
| `hooks`, `stopHookCap` | None; 8 |
| `background` | None. Work beside the agent's turns (`Background`: `take()`, `wait(signal)`, `stop()`): its reports reach the model as notices, the run waits for them when the model ends its turn, and stops the work when it ends for another reason. `remind()`, which may be left out, says after a compaction what is going on. `BackgroundCommands` is one |
| `instructions` | None. `agentsMd(opts?)` reads `AGENTS.md` files |
| `skills`, `skillBudgetTokens` | None; 2,000 |
| `deferred` | None. Tools reached through `tool_search` and `tool_call` |
| `compaction` | On, window unknown: `{ contextWindow?, reserveTokens?, keepTokens?, prompt? }`, or `false` |
| `maxDepth`, `maxConcurrent`, `maxResultChars` | 1, 4, 32000: sub-agents can't start their own; 4 run at once; longer answers are cut to their end |
| `maxTurns`, `maxTokens` | No limit of model turns per run, so set one for a run that nobody watches; 64000 output tokens per turn. A message that comes in the last turn is not read in this run. With `limitNotices` that turn has no tools, and what works in the background is stopped before it |
| `log` | A log to resume from |
| `replay` | A recorded log to replay, with recorded or re-executed tool results |
| `showThinking`, `fallbacks`, `compat` | `true`, `true`, `false` |
| `cacheKey` | A random key per agent, kept by `fork()`, `continueWith()` and sub-agents. Sent to OpenAI's API as `prompt_cache_key` |

### Runs and events

| Export | What it is |
|---|---|
| `Run` | `AsyncIterable<Envelope>`, `send(input)`, `result` |
| `Input` | `steer` (a message at the next step; `by?` says in the log who wrote it), `notice` (`content`, `source?`), `approve` (`id`, `allow`, `reason?`), `interrupt` |
| `Envelope` | `{ seq, agent, time, event }` |
| `LogEvent` | Durable: `user`, `model_response`, `partial_response` (the text of an answer that was cut off), `tool_result`, `notice`, `hook`, `approval`, `retry` and `failure` (with `time`; never shown to the model), `done` |
| `LiveEvent` | Progress: `text`, `thinking`, `call_writing`, `call_written`, `tool_call`, `approval_request`, `fallback`, `waiting` (the model has ended its turn, and the run waits for the work beside it; not in the last turn) |
| `RunResult`, `StopReason` | `end_turn`, `max_tokens`, `max_turns`, `refusal`, `interrupted`, `blocked` |
| `fold`, `apply`, `toJSONL`, `fromJSONL` | Rebuild messages from a log; read and write logs as JSON Lines |
| `outputText` | A tool output as display text (`[image]` per image) |

Every request of an agent has the same system prompt and tools, and its messages only grow, so each request
starts with the previous one byte for byte and the provider's prompt cache keeps hitting. Context that changes
mid-session (an edited instruction file, a hook's message) goes in as a notice: `agent.notice()` or a `notice`
input. It is logged, and reaches the model before its next turn as a `<notice source="...">` text block appended
to the last user message (the prompt, or the turn's tool results). A notice does not keep a finishing run going;
one still pending when a run ends goes with the next run's first turn.

The event format is documented for users in [JSON and RPC](../code/docs/json-and-rpc.md).

### Tools

| Export | What it is |
|---|---|
| `read`, `write`, `edit`, `shell`, `ls`, `glob`, `grep` | The built-in tools |
| `coreTools`, `allTools`, `readOnlyTools`, `toolsByName` | Sets of them |
| `BackgroundCommands` | [Shell tools whose commands may go on](#background-commands) beside the agent's turns; `CommandInfo` describes one command |
| `Tool`, `ToolContext`, `ToolError`, `Permission` | Writing your own: `read` tools run without approval and, next to each other, in parallel; `write` and `exec` pass the gates and run one at a time, as do `read` tools with `mayChange` |
| `ToolOutput` | What `run` returns: text, or text and image blocks. Anthropic gets the blocks as they are; OpenAI-style APIs get the text (an `[image]` line per image) with the images in a user message after it |
| `validate(schema, value)` | The JSON Schema subset tool inputs are checked against |
| `walk`, `globMatcher`, `matchesGlob`, `pathOf`, `relPath`, `truncate` | Helpers the built-in tools use |

The file tools keep encoding, BOM, line endings and the final newline, and refuse files that are not UTF-8. `edit`
matches a snippet whether its lines end in LF or CRLF, and each line keeps its own ending, also in a file that mixes them.
`write` keeps CRLF when every line of the old file ended in it, and says so, but not for a script that starts with `#!`; over a file that mixes them it writes what it is given.

### Executors

| Export | What it is |
|---|---|
| `Executor` | Where tools act: `cwd`, `platform`, `shell`, `exec` (with `onOutput` for output as it comes), `resolve`, `readFile`, `writeFile`, `list`, `exists`, and optionally `lock`, which keeps other agents from a file while a tool changes it |
| `LocalExecutor(cwd, { passSecrets, shell })` | This machine. File access is confined to `cwd`, symlinks included. Shell commands run in bash (on Windows Git Bash, else Windows PowerShell; `shell` picks another, by path or by its name on PATH) with credential-like variables removed from their environment unless `passSecrets` names them; a timeout or interrupt kills the whole process tree (on Windows not a process whose parent had already ended, unless Git Bash's own process table still links it) |

`LocalExecutor` confines file tools, not shell commands. It is not a sandbox; see
[Permissions and security](../code/docs/permissions-and-security.md). For isolation, implement `Executor`
over a container; `@pure-agent/bench` has a Docker one.

## Documentation

- [ARCHITECTURE.md](../../ARCHITECTURE.md): the loop, the log and the executor port.
- [@pure-agent/team](../team): ready-made topologies on `fork()` and `asTool()`.
- [CHANGELOG.md](CHANGELOG.md).
