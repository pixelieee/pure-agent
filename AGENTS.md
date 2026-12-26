# Development rules

Rules for anyone changing this repository: coding agents and people. Read this file, then
[ARCHITECTURE.md](ARCHITECTURE.md). The review and merge process is in [CONTRIBUTING.md](CONTRIBUTING.md).

## Commands

Node 20 or later. Run everything from the repository root.

| Task | Command |
|---|---|
| Install | `npm ci --ignore-scripts` |
| Build all packages | `npm run build` |
| Build and run every test | `npm test` |
| One test file (after a build) | `node --test packages/core/test/core.test.mjs` |
| One test by name | `node --test --test-name-pattern="Shift\+Enter" packages/tui/test/editor.test.mjs` |
| Run pure on a real model (about a minute; uses your provider and key) | `npm run test:live` |
| Check the dependency rule | `node scripts/check-deps.mjs` |
| Check for leftovers | `node scripts/check-leftovers.mjs` |
| Check action and image pins | `node scripts/check-pins.mjs` |
| Run Pure Code from source | `node packages/code/dist/main.js` |

Tests run against the built `dist/` files, so build after changing `src/`. `npm test` needs no network and no
API keys. Run it before every push.

## Dependency rule

```
ai, tui             ← nothing of ours
core                ← ai
team, bench, mcp    ← core, ai
code                ← core, ai, tui, mcp
```

- Import another package only through its entry point: `@pure-agent/core`, never
  `@pure-agent/core/src/...` or a relative path into another package.
- `ai` knows nothing about agents, tools or files. `core` knows nothing about terminals, settings files or
  which provider a user picked. `tui` knows nothing about agents or models.
- Only `code` reads `process.argv`, the user's settings files or the terminal.
- `scripts/check-deps.mjs` enforces this in CI, reading the table in ARCHITECTURE.md.

## Nothing left behind

- **A replacement deletes what it replaces**, in the same pull request: code, tests, docs, and options that never shipped.
  Git keeps the old version.
- **No compatibility code for what never shipped.** Change the format and delete the old one.
- **"Never shipped" means not in the latest `v*` tag**, whatever `main` has. Look from the repository root:
  `git tag -l "v*" --sort=-v:refname` (no tag listed: `git fetch --tags` first), then `git grep -e "<name>" <tag>`.
  Search for the flag, setting, file or format the code handles, not for the code's own name: newer code that reads or
  guards against what a released version wrote has users too, and stays.
- **Docs describe what is, not what was.** Rewrite the page; no second version beside it. History goes in the changelog.
- **Look before you add.** Search the package for a helper that already does it.
- `scripts/check-leftovers.mjs` enforces part of this in CI: unreached files, unused exports, files over 600 lines, dead links
  and names in the docs. `agent.ts` and `app.ts` were longer when the limit came: their numbers in the script may only go down.

## Code style

- **Strict TypeScript, ESM.** No `any` without a comment that says why. Prefer `unknown` and narrow it.
- **Tagged unions over shape checks.** Give variants a `type` or `kind` field and `switch` on it; do not
  tell them apart with `"field" in value`.
- **Validate at trust boundaries only:** command-line arguments, settings files, environment variables, model
  output (tool inputs), RPC input, and files read from disk. Inside the code, trust the types.
- **Static imports only.** No `await import()`, no `require`, no imports inside functions.
- **One concept per file**, with a comment at the top that says what the file is for.
- **A doc comment on every export**: what it is or does, in a sentence or two; the non-obvious contract
  (units, who owns a resource, what throws).
- **No side effects at import time**, except in the entry point of a command.
- **Keys go through the keymap.** In the TUI, keys map to intents (`send`, `steer`, `interrupt`,
  `newline`, ...) in one table, and the handler, the hints and the `?` sheet read that table. Do not compare
  raw key names in a component.
- **Colours by role.** Components ask the theme for a role (`accent`, `muted`, `error`, `diffAdd`, ...).
  Raw hex values live only in the theme's token table.
- **Errors.** Expected failures are typed (`ProviderError`, `ToolError`) and carry a message fit to show
  the user. Tool failures go back to the model as results; they never escape the loop.
- **Windows is a first-class platform.** Paths, shells (PowerShell), line endings and the console behave
  differently; test or reason about both.
- **No secrets in output.** Never print a key, a token, or the value of a base URL variable; print the
  variable's name.

## Tests

- `node:test`, one test file per module: `packages/<pkg>/test/<module>.test.mjs`. Tests that span packages
  live in the root `test/`.
- **Two kinds of proof.** A scripted model shows that the code is right; only a real one shows that the feature
  works. A change to what the model sees or does (prompts, tools, the loop, providers, sub-agents, swarm mode) needs
  a real run before it merges: `npm run test:live`, or `pure` on a task that uses the change. Say in the pull
  request what ran, on which model, and what came out. The one exception: CONTRIBUTING.md, when the provider is down.
- **Scripted tests are for what a real run can't show on demand**: error paths, races, limits, permissions, parsing,
  exact output, regressions. Don't script a model's answers to show that a model would give them.
- **`npm test` is hermetic.** No network, no real model, no API keys, no dependence on the user's home directory: it
  runs on every push, forks included. Use temporary directories (`PURE_HOME` pointed at one) and `@xterm/headless`
  for screens.
- **No sleeps and no retries.** A flaky test is a bug: find the cause, or delete the test and say why.
- **Regression tests cite the issue**: `test("... (#123)", ...)`.
- New behaviour, and a bug fix, comes with a scripted test that fails without it, for what the code alone decides. The
  real run comes on top of that; neither stands in for the other.

## Git

- **Conventional Commits.** Pull request titles, and so the squash commits on `main`, are
  `type(scope): summary`. Type is one of `feat`, `fix`, `perf`, `refactor`, `test`, `docs`, `ci`, `build`,
  `chore`, `revert`. Scope is the package: `ai`, `core`, `tui`, `code`, `team`, `mcp`, `bench`; several are
  comma-separated; none for repository-wide changes. The summary is imperative and lower case, at most 72
  characters for the whole title: `fix(core): stop the process tree on timeout`.
- **Small pull requests.** One change each. Split larger work by layer: `ai`, then `core`, then the package
  that uses it, then docs.
- **Branch from `main`**: `feat/...`, `fix/...`, `docs/...`, `refactor/...`, `chore/...`.
- **Never commit secrets**: no keys, tokens, private URLs or personal data in code, tests, fixtures, logs or
  pull requests. Keys live in your environment or in GitHub Actions secrets.
- **Pinned dependencies.** Add a runtime dependency only with a reason in the pull request; the bar is high.
  GitHub Actions are pinned to a commit SHA and Docker images to a digest (`scripts/check-pins.mjs`).
- **The lockfile is code.** Review changes to `package-lock.json` like any other diff; do not regenerate it
  in a pull request about something else.
- **Commit messages end with how the change was verified**, for example `Verified: npm test` or
  `Verified: none (docs only)`.

## Documentation

- User-visible behaviour (flags, keys, slash commands, settings, environment variables, events, files on
  disk) is documented in [`packages/code/docs/`](packages/code/docs/index.md). A pull request that changes
  it updates the page in the same pull request.
- Each package has a `README.md` (what it is, a minimal example, the API) and a `CHANGELOG.md` (Keep a
  Changelog; add a line under `## [Unreleased]` for every user-visible change).
- Moving code between packages or changing the dependency rule updates ARCHITECTURE.md.
- The root `docs/` directory is the pure-agent.dev website, not documentation source.
- Write plain, direct technical English: short sentences, tables for reference, commands that were run.
  No marketing language, no emoji.
