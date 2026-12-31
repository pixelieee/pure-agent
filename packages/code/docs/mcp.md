# MCP servers

pure connects to [MCP](https://modelcontextprotocol.io) servers and gives the model their tools. The servers
are declared in Claude Code's `mcpServers` format.

## Where servers are declared

| File | Starts |
|---|---|
| `~/.pure/mcp.json` | Always |
| A file passed with `--mcp-config <file>` (repeatable) | Always |
| `.mcp.json` at the repository root (the directory holding `.git`) | Only after you approve it with `/mcp approve`, or with `--trust-project-mcp` for one run |

An approval is bound to a hash of the server's declaration: editing it in `.mcp.json` makes it wait for
approval again. An edit of the program or script that it runs is not noticed. Approvals are kept in `~/.pure/mcp-approvals.json`, by repository. When project servers wait,
pure says so when it starts. If a project declares a server with the same name as one of yours, yours is used;
the project can only turn it off (`"enabled": false`) or make it `"exposure": "deferred"`.

A file that is not valid JSON starts nothing; pure says so when it starts, and `/mcp` too, with the line and column.

```json
{
  "mcpServers": {
    "github": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "..." }
    },
    "docs": { "url": "https://mcp.example.com/mcp", "headers": { "Authorization": "Bearer ..." } }
  }
}
```

## Fields

| Field | Meaning |
|---|---|
| `command`, `args`, `env`, `cwd` | A stdio server: the program pure starts, in the project directory unless `cwd` says otherwise. A project's server runs in the repository root, wherever in it pure was started, and its `cwd` starts from there. A name (`npx`) is looked up on PATH only; a program in that directory needs its path (`./server`). On Windows this also holds for what `cmd` or an npm script in the server starts |
| `url`, `headers` | A streamable HTTP server. `headers` are read from your own files only; a project's are ignored |
| `type` | `stdio` or `http` (also `streamable-http`), optional. SSE servers are not supported |
| `enabled` | `false` declares the server without starting it. `"disabled": true`, as other programs write it, does the same |
| `exposure` | `deferred` (default) or `direct` (below) |
| `autoApprove` | `none` (default), `readOnly` (tools the server marks read-only run without asking) or `all`. With `all`, the calls of a tool that is not marked read-only run one at a time |
| `askInPlan` | A list of tools, by the names the server gives them (`["open_page"]`), that ask you in [plan mode](permissions-and-security.md#permission-modes) instead of being refused. Read from your own files only; a project's is ignored |
| `timeouts` | `{ "connectSec", "listSec", "callSec" }`, 1 to 3,600. Defaults 30, 30 and 300; progress from the server restarts the call's clock, up to an hour |
| `protocol` | `auto` (default), `legacy` (the 2025 handshake) or `2026-07-28` |

Any other field is ignored, with a warning when pure starts. Two kinds keep the server from starting instead, since without them
it could do more than was meant: fields that limit it in other programs (`disabledTools`, `includeTools`, `readOnly`, ...), and
fields that are nearly one of these (`enable`). `disabled`, and `isActive` or `active`, turn a server off as `enabled` does. `autoApprove` as a list of tools is ignored: each tool asks.

In your own files, `${NAME}` in `command`, `args`, `env`, `url` and `headers` stands for the value of that environment
variable, so that a key need not be in the file: `"headers": { "Authorization": "Bearer ${DOCS_TOKEN}" }`.
`${NAME:-default}` gives a value for when it is not set or empty; without one the server is not started, and pure says which
variable is missing. `/mcp` shows the names, not the values, and so does a server's error. `cwd` takes no variables, and a default can't have one in
it. Write `$${` for a `${` that is meant as it stands, as in a script: `"args": ["-c", "echo $${HOME}"]`. A file given with
`--mcp-config` counts as your own, wherever it lies: its variables are filled in. In a project's `.mcp.json` they stay as they are written.

Server names are 1 to 32 letters, digits, `_` or `-`. A tool is named `mcp__<server>__<tool>`, cut to 64
characters with a hash suffix when longer. That name is what approvals, hooks (`PreToolUse` matchers) and the
log see.

## Changing servers while pure runs

pure reads the files when it starts. `/mcp reload`, or [`reload_mcp`](json-and-rpc.md#requests) over `--rpc`, reads them again:

- A server that is new, or no longer `"enabled": false`, starts.
- One that is gone, turned off or declared otherwise is closed; if it is declared otherwise, it starts again.
- One that is declared as before goes on, also when it has failed: `/mcp reconnect` tries that one again.
- A project's server that was edited waits for approval again, also with `--trust-project-mcp`: that is for what was there at
  the start. The workers of a [swarm](subagents.md#swarm-mode) go by the same: what waits for approval here does not run there.
- When you said "Yes, always" to a tool of a server that is closed, that no longer counts, and a call that waits, for you or for a hook, is refused.
- A swarm's worker that is at work keeps the servers that it started with until its task ends.

The model is told before its next turn which tools came and went. If the conversation had no MCP servers before, it gets them
with the next task. A `direct` server that starts now is served as deferred.

## How the model uses them

The model is not sent every tool's schema. The end of the system prompt lists the MCP tools by name, with
short descriptions, and two tools reach them: `tool_search` returns the schemas of the tools it asks for, and
`tool_call` runs one. Tools that appear or disappear later (a server connects, or changes its list) are
announced before the model's next turn, so the cached request prefix is kept.

With `"exposure": "direct"`, a server's tools are declared to the model like built-in tools instead. That only
works for servers connected before the first request; one that connects later is used as deferred. So is one that is not
connected yet when [swarm mode](subagents.md#swarm-mode) is turned on: with `--rpc --swarm` that is each of them.

Servers connect in the background when pure starts; one that fails does not stop the others. pure names it with the
reason, in the transcript or on stderr, and `tool_search` tells the model which servers have failed or are still
connecting when it finds no tool. With a task on
the command line or `--json`, pure waits for every server to connect or fail before the first request. With `--rpc` it waits too, but
at most until 10 seconds after the start or the last reload (`PURE_MCP_WAIT`), and [tells the client](json-and-rpc.md#output) how each server is.

## Approval and safety

- An MCP tool counts as `exec`: it asks for approval unless `--allow exec` (or `-y`) is given, or the server's
  `autoApprove` covers it. The server's own hints (read-only, destructive) are never trusted on their own.
- In plan mode a tool that needs approval is refused, unless `askInPlan` names it: then pure asks you, each time, also after a
  "Yes, always" in another mode. It never makes a call run by itself, and it changes nothing in the other modes. A
  [swarm](subagents.md#swarm-mode)'s workers are refused all the same.
- A stdio server inherits your environment without variables that look like secrets (`*TOKEN*`, `*SECRET*`,
  `*API_KEY*`, `*PASSWORD*`, ...). Give it a key through its `env`.
- `ELECTRON_RUN_AS_NODE` is left out too: pure keeps it to itself. A server that runs on the Node inside an Electron app (its
  `command` is that app's program) needs `"env": { "ELECTRON_RUN_AS_NODE": "1" }`.
- A project's server may not set variables that change what runs (`PATH`, `NODE_OPTIONS`, `LD_PRELOAD`, ...);
  `/mcp` names any that were dropped.
- Output over 20,000 characters is cut; the whole of it is saved under `~/.pure/mcp-output/`, and the model is
  told where. Opportunistic background pruning on spill removes files older than 7 days and trims oldest files past a
  soft cap of 200 (protecting files written within the last 10 minutes; unrelated files are left alone unless they share
  the legacy `<timestamp>-<server>-<tool>.txt` basename format). At most four images are kept per result.
- A call that may have run is never sent again on its own. When a server drops or cannot be reached, its tools stay
  listed and the next call reconnects. An HTTP server that has restarted refuses a call of the old session; when it refuses
  a ping there too, pure opens a new session and sends that call there.

Sub-agents with a fixed tool list (`explore`, and agent files with `tools:`) get no MCP tools; `general` and
agent files without `tools:` get the same ones as the main agent.

## Commands and flags

| | |
|---|---|
| `/mcp` | The servers: state, tool count, errors, and which wait for approval, each of those with its whole declaration as `.mcp.json` has it and the directory it runs in (`cwd`). Characters that show nothing are written out (`\u200b`). In an error, marks such as `<args[1]>` stand for values of the declaration |
| `/mcp approve` | Approve the waiting servers that `/mcp` listed and start them together. One that is declared anew meanwhile waits for its own approval. If one was not listed yet, it lists them and approves none; if `.mcp.json` has changed since pure read it, it approves none: `/mcp reload` first. Over [`--rpc`](json-and-rpc.md#requests): `mcp`, `approve_mcp`, `revoke_mcp` (takes an approval back), `reconnect_mcp`, `reload_mcp` |
| `/mcp reconnect <name>` | Connect a server again, at once also when it has just failed; or start one that you approved in another pure |
| `/mcp reload` | Read the files again ([above](#changing-servers-while-pure-runs)) |
| `--mcp-config <file>` | Also start the servers in this file |
| `--no-mcp` | Start no servers |
| `--preset core` | Start no servers ([presets](configuration.md#presets)) |
| `--trust-project-mcp` | Start this project's servers without approval, for this run only |

`/status` shows how many servers are ready and how many tools they offer.
