# Changelog

All notable changes to `@pure-agent/mcp` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the package follows
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `McpHub.toolNames(server)`: the names of a server's tools, and `isSecretName(name)`.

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
