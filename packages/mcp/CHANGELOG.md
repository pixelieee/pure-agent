# Changelog

All notable changes to `@pure-agent/mcp` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `askInPlan` in a declaration, and `McpHub.asksInPlan(tool)`: the tools of a user's server that a gate may ask about while it
  refuses all others that need approval. Never one of a project's server.
- `McpHub.serves(tool)`: whether a tool still is one of the server that is declared now, after `replace()`.
- `McpHub.replace(servers, about?)`: go by other declarations while the hub is in use. `toolPrefix(server)`: what the names of a
  server's tools start with.
- `McpHubOptions.secrets`: values of a declaration to keep out of a server's error texts, by server and name.
- `SERVER_KEYS`: the keys that a declaration may have. `checkServer` takes `streamable-http` as a `type`.
- `McpHub.unavailable()`: the servers that have failed or still connect, with the reason, for the answer of `tool_search`.
- `McpHub.toolNames(server)`: the names of a server's tools.
- A tool that `autoApprove: "all"` lets run without asking has `mayChange`, unless its server marks it read-only: its calls run one at a time.

### Changed

- An HTTP server that no longer knows the session, as after a restart, gets a new one, and the call that it refused is sent
  again there. A ping of the old session tells it from a tool's own error. Its tools stay listed meanwhile, and an interrupt ends
  a call that waits for the connection. When a server can't be reached, its state is `disconnected`, and the next call connects again.
- `reconnect(name)` and `enable(name)` connect at once, also right after a failure. Calls of a server's tools still wait.
- A server's `error` has marks, such as `<args[1]>`, in place of the arguments, environment values, headers and the login and
  query of the URL that its declaration gives. Plain words and paths on this disk stay.
- `checkServer` refuses a name in `env` that is empty or has a `=` or a NUL in it.
- A server's `command` is looked up on PATH only, and so is the program that a script's first line names. One in the server's
  directory needs its path (`./server`). A name that is not on PATH is an error that says so.
- On Windows, `cmd` and npm scripts in a server look names up on PATH only as well.
- On Windows, a `.cmd` file is started only when `ComSpec` holds the path of cmd.exe.
- A project server may not set `SystemRoot` or `windir`.

## [0.1.0] - 2026-12-17

### Added

- `McpHub`: connects to MCP servers over stdio and streamable HTTP with the official SDK v2, and serves their
  tools as core deferred tools. Parallel startup where one failure never fails the others; 64-character names with
  a hash suffix; per-phase timeouts with progress reset; output cut at 20,000 characters with an optional spill;
  at most 4 images; secret-filtered environments; `list_changed` refresh; reconnect with backoff and a crash guard,
  never replaying a call; `autoApprove` for read-only tools; direct exposure.
- `McpHub.enable(name)`: start a server declared with `enabled: false`, once approved.
- `checkServer`, `mcpToolName`, `serverHash`, `serverEnv`, `toOutput`.

### Fixed

- Closing an MCP server during startup now stops protocol fallback and prevents late tool discovery from reopening it.
