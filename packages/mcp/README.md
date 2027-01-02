# @pure-agent/mcp

An MCP client for Pure Agent. `McpHub` connects to MCP servers over stdio or streamable HTTP and serves their
tools to an agent as deferred tools: the model sees a short catalog and reaches each tool through `tool_search`
and `tool_call` (see `AgentOptions.deferred` in `@pure-agent/core`), so dozens of tools cost a few lines of the
system prompt instead of every schema in every request.

Built on the official MCP TypeScript SDK v2 (`@modelcontextprotocol/client`).

## Install

```sh
npm install @pure-agent/mcp @pure-agent/core
```

## Example

```ts
import { Agent } from "@pure-agent/core";
import { McpHub } from "@pure-agent/mcp";

const hub = new McpHub({
  github: { command: "npx", args: ["-y", "@modelcontextprotocol/server-github"], env: { GITHUB_TOKEN: "..." } },
  docs: { url: "https://mcp.example.com/mcp" },
});
void hub.start();          // connect in the background
await hub.ready(2000);     // give servers up to 2 s before the first request

const agent = new Agent({ deferred: hub });
await agent.run("Open an issue for the failing test");
await hub.close();
```

## Behaviour

| Topic | What it does |
|---|---|
| Transports | stdio (`command`, a path or a name on PATH, `args`, `env`, `cwd`) and streamable HTTP (`url`, `headers`). Not SSE. |
| Protocol | `protocol: "auto"` (default): stdio tries the 2025 handshake, then the 2026-07-28 probe; HTTP probes first, then falls back. `"legacy"` or `"2026-07-28"` pins one. |
| Startup | `start()` connects every enabled server in parallel. A server that fails is reported in `status()` and never fails the others. |
| Names | `mcp__<server>__<tool>`, other characters replaced by `_`. Over 64 characters, or taken, it is cut and given `_` and 8 hex digits of a hash. |
| Approval | Every MCP tool is `exec` (asks, under a gate). `autoApprove: "readOnly"` makes tools the server marks `readOnlyHint` `read`; `"all"` makes all of them `read`. Annotations are otherwise only shown. `askInPlan: ["tool"]` approves nothing: `hub.asksInPlan(tool)` tells a gate that only plans that it may ask about this tool instead of refusing it. It is false for a server whose scope is `project`. |
| Timeouts | Connect 30 s, `tools/list` 30 s, `tools/call` 300 s, reset by progress, at most 3,600 s; close 5 s. `timeouts: { connectSec, listSec, callSec }` overrides them, clamped to 1 to 3,600 s. A timed-out or interrupted call is cancelled on the server. |
| Output | Text over 20,000 characters is cut; with the `spill` option the whole text is saved and its path given. At most 4 images per result. An error result becomes an error for the model. |
| Environment | A stdio server inherits this process's environment minus names that look like secrets (`*TOKEN*`, `*SECRET*`, `*API_KEY*`, ...), plus its own `env` (names without `=`). A project server (`scopes`) may not set execution-altering variables such as `NODE_OPTIONS`, `LD_PRELOAD` or `PATH`. |
| Changes | `notifications/tools/list_changed` refreshes a server's list (debounced 300 ms); the agent tells the model what was added or removed. |
| Other declarations | `replace(servers, about?)` (`about`: `scopes` and `secrets`, as in the options) closes the servers that are gone, turned off or declared otherwise, starts the new ones, and leaves the rest connected. |
| Disconnects | A server that drops keeps its last tool list; the next call reconnects, backing off 1 s to 30 s, and after 5 failures in 30 s it stops trying for 30 s. A call that may have reached the server is never sent again. |
| Direct tools | `exposure: "direct"` servers: `directTools()`, called once before the first request, returns their tools to declare in `AgentOptions.tools`. A direct server that connects later is served as deferred. |

## API

| Export | What it is |
|---|---|
| `McpHub(servers, opts?)` | The servers of one process; implements core's `DeferredTools`. `start()`, `ready(ms)`, `list()`, `get(name)`, `instructions()`, `directTools()`, `status()`, `toolNames(server)`, `onChange(fn)`, `reconnect(name)`, `enable(name)`, `replace(servers, about?)`, `serves(tool)`, `close()`. Options: `scopes`, `secrets` (values to keep out of error texts), `cwd`, `spill(text, {server, tool})`, `client`. |
| `McpServerConfig` | One server's declaration (an `mcpServers` entry). |
| `checkServer(name, cfg)` | Problems with a declaration read from a file, as messages. |
| `SERVER_KEYS` | Every key that a declaration may have. |
| `mcpToolName(server, tool, taken?)` | The model-facing name. |
| `toolPrefix(server)` | What the model-facing names of a server's tools start with. |
| `serverHash(name, cfg)` | sha256 of a declaration with sorted keys: what an approval of a project server is bound to. |
| `serverEnv(env, scope, base?)` | The environment a stdio server starts with. |
| `toOutput(result, spill?)` | A `tools/call` result as a tool output. |

Reading config files, asking the user to trust a project's servers and showing `/mcp` are the app's job (Pure Code).
