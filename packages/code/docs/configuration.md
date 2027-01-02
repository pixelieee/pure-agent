# Configuration

pure is configured by flags, environment variables and two settings files. Flags win over the
environment, the environment wins over the files, and the project file wins over the user file.

## Settings files

| File | Scope |
|---|---|
| `~/.pure/config.json` | You, in every project. On Windows, `%USERPROFILE%\.pure\config.json`. `PURE_HOME` moves the whole directory |
| `.pure/config.json` | One project: the working directory (`-C`, else the current directory) |

Both are JSON objects with these optional fields:

| Field | Values | Default |
|---|---|---|
| `provider` | `anthropic`, `openai`, `openai-compatible`, or one of your `providers` | From the credentials that are set |
| `model` | A model id, without the provider prefix | The provider's default |
| `effort` | `minimal`, `low`, `medium`, `high`, `xhigh`, `max` | `high` |
| `preset` | `core`, `code` ([presets](#presets)) | `code` |
| `theme` | `dark`, `light` | From `COLORFGBG`, else `dark` |
| `mode` | `ask`, `accept-edits`, `plan`, `auto`; for the TUI, `--rpc` ignores it. A project file can only make it stricter: `plan`, then `ask`, `accept-edits`, `auto` | `ask` |
| `thinking` | `full`, `brief`, `hide` (what `/view` saves) | `full` |
| `scheme` | a colour scheme: `pure`, `classic`, `one-dark`, `dracula`, `tokyo-night`, `catppuccin`, `github`, `nord`, `gruvbox`, `rose-pine`, `monokai` (what `/view` saves; `PURE_SCHEME` wins) | `pure` |
| `toolOutput` | `brief`, `full` (what `/view` saves) | `brief` |
| `skills` | `{ "paths": [...] }`: more directories to find [skills](skills.md) in. A project's are added to yours, and must lie in its repository. `"disabled": [...]`: the names of skills to leave out, in your own file only | none |
| `repeatGuard` | `false` turns off the guard against a tool that keeps returning the same result for the same input; `{ "notices": [3, 5, 8, 12], "stopAt": 13, "exempt": [], "resetAfter": [] }` changes it (`stopAt: false` never stops; `checklist` is always exempt) | on, with those numbers |
| `compaction` | `{ "auto": false }` turns automatic compaction off; `{ "reserveTokens": n }` (1,024 to 1,000,000) is how much of the window to keep free: compaction starts past the window less this ([/compact](slash-commands.md#compact)) | on; max(16,384, 15% of the window) |
| `shell` | The shell the `shell` tool runs in: a path to bash or PowerShell, or a name, looked up on PATH only (`pwsh`). User file only | bash; on Windows Git Bash, else Windows PowerShell ([Windows](windows-and-terminals.md#shell-commands)) |
| `protectedPaths` | More names whose writes always ask ([protected paths](permissions-and-security.md#protected-paths)), at any depth. They add to the built-in list. User file only | none |
| `swarm` | [Swarm mode](subagents.md#swarm-mode): `{ "workers": 4, "tokens": 500000 }`: how many workers are busy at once (1 to 16), and the tokens all of them may use in a conversation. User file only | 4 workers, no token limit |
| `agents` | The model and effort of [sub-agents and workers](subagents.md#agents), by the agent's name: `{ "explore": { "model": "openai/gpt-6.3-astra", "effort": "low" } }`. User file only | The main agent's |
| `narrate` | `true` reminds the model to say what it does while it works, before its first call and after a while without a word; [`/narrate`](slash-commands.md#narrate) changes it. Not in runs that nobody reads along: one-shot without a terminal, `--json`, a swarm's workers. User file only | `false`; `true` with `--checklist` |
| `enterWhileRunning` | What Enter does with a message while a task runs, in the TUI: `steer` sends it to the task, which gets it at its next step; `queue` keeps it for after the task. Ctrl+Enter does the other. User file only | `steer` |
| `memory` | `false` gives the model no [memory](memory.md). `"ask"` lets it save nothing by itself, only [suggest](memory.md#suggestions). User file only | `true` |
| `providers` | Your own providers: name → `api`, `baseURL`, `keyEnv`, `model` ([details](providers-and-models.md#your-own-providers)). User file only | none |

```json
{
  "provider": "openai",
  "model": "gpt-6.2-sol",
  "effort": "medium",
  "mode": "accept-edits"
}
```

An unknown field, a bad value or a file that is not valid JSON is ignored, with a warning on stderr:

```
pure: /home/me/proj/.pure/config.json: bad value for "theme", ignored
pure: /home/me/proj/.pure/config.json: unknown setting "foo", ignored
```

Settings files never hold keys. `/model`, `/effort` and the first-run setup write the user file (mode 0600,
in a directory with mode 0700 on Linux and macOS), as does `save_settings` of
[`--rpc`](json-and-rpc.md#requests); they keep the fields they do not change. A user file that does not hold a
JSON object is never written over: pure says so and saves nothing until you fix or move it. pure never writes
the project file.

When the saved `provider` can't be used, as its key is not set, pure uses no other one in its place: see
[When the chosen provider can't be used](providers-and-models.md#when-the-chosen-provider-cant-be-used). A key given for one
session in the setup is not saved, and neither is its provider.

A project file comes with the repository, so there are settings that it cannot change; see
[Permissions and security](permissions-and-security.md#settings-from-a-repository).

## Presets

A preset chooses which layer pure runs as. Each is named after the package whose layer it is.

| Preset | Tools the model gets | Also |
|---|---|---|
| `code` (default) | `read`, `write`, `edit`, `shell`; `agent` ([sub-agents](subagents.md)); `ask_user` and `remember` ([memory](memory.md#suggestions)) when someone can answer; the tools of your [MCP servers](mcp.md) | All of pure |
| `core` | `read`, `write`, `edit`, `shell`: the tools of `@pure-agent/core` | No sub-agents, no `ask_user` and no [memory](memory.md); MCP servers don't start |

In both, your AGENTS.md (or CLAUDE.md), [skills](skills.md) and [hooks](hooks.md) apply: they are yours, not pure's.
`--tools` names the tools in either preset, and then pure adds none of its own.

Choose one with `--preset core`, or `"preset": "core"` in a settings file.

## Precedence

| Setting | Order, first wins |
|---|---|
| Provider | `--provider`, prefix on `-m`, `PURE_PROVIDER`, settings file, prefix on `PURE_MODEL`, credentials. See [Providers and models](providers-and-models.md#choosing-a-provider) |
| Model | `-m`, `PURE_MODEL`, settings file, `ANTHROPIC_MODEL` (anthropic only), the provider's default |
| Effort | `-e`, `PURE_EFFORT`, settings file, `high` |
| Preset | `--preset`, settings file, `code` |
| Theme | `PURE_THEME`, settings file, `COLORFGBG`, dark |
| Permission mode | `--yolo` (yolo), `--yes` or `--allow write,exec` (auto), `--allow write` (accept-edits), settings file, `ask` |
| Compatible mode | `--no-compat`, `--compat`, `PURE_COMPAT=1`, a known compatible host |

## Flags

| Flag | Effect |
|---|---|
| `-C, --cwd <dir>` | Working directory. File tools are confined to it (default: the current directory) |
| `-P, --provider <name>` | `anthropic`, `openai`, `openai-compatible`, or one of your `providers` |
| `-m, --model <id>` | Model id, or `<provider>/<id>`; on anthropic also `opus`, `sonnet`, `haiku`, `fable` |
| `-e, --effort <level>` | `minimal`, `low`, `medium`, `high`, `xhigh`, `max` |
| `--preset <name>` | `code` (default) or `core`: see [Presets](#presets) |
| `-t, --tools <list>` | Comma-separated tools (default `read,write,edit,shell`; also `ls`, `glob`, `grep`); `none` for no tools |
| `-s, --system-prompt <text\|@file>` | Replace pure's own system prompt, with the text or the contents of a file; AGENTS.md, skills and the MCP catalog still follow (`--system` is the old name) |
| `--append-system-prompt <text\|@file>` | Add to the end of the system prompt, after everything else; repeatable; sub-agents don't get it |
| `-a, --allow <list>` | Run these without asking: `write`, `exec`, or `all`; `protected` (named on its own) also runs writes to [protected paths](permissions-and-security.md#protected-paths) |
| `-y, --yes` | Same as `--allow all` |
| `--yolo` | Everything runs without asking, [protected paths](permissions-and-security.md#protected-paths) too: `--allow all,protected`, and the TUI starts in `yolo` mode |
| `--pass-env <names>` | Let shell commands see these variables; comma-separated or repeated |
| `-j, --json` | Print events as JSON lines |
| `--rpc` | stdio JSON-lines protocol |
| `--session <file>` | Load the conversation from this `.jsonl` file and save it back at each step |
| `--save` | With `--rpc`: save the conversation as a [session](sessions.md#what-is-saved). The other modes do so anyway. Not with `--no-session` or `--session` |
| `--checklist` | With `--rpc`: give the model the [`checklist`](json-and-rpc.md#checklist) tool, and, unless `narrate` is `false`, remind it to say what it does while it works. No effect with the `core` preset or `--tools` |
| `-c, --continue` | Continue the latest saved session of this directory |
| `--resume <id>` | Continue a saved session: id, id prefix, or number from `/resume` |
| `--max-turns <n>` | Stop a task after this many model turns (no limit by default) |
| `--timeout <duration>` | Stop a task after this long: `90s`, `30m`, `2h` |
| `--json-schema <json\|@file>` | One task: the answer is JSON in this shape, [alone on stdout](quickstart.md#one-task-from-the-shell) |
| `--swarm` | [Swarm mode](subagents.md#swarm-mode): the agent splits the task among workers that run at the same time |
| `--no-thinking` | Do not ask the provider for thinking |
| `--no-context-files` | Read no [instruction files](instructions.md) (`AGENTS.md`, `CLAUDE.md`) and no [memory](memory.md) |
| `--no-hooks` | Run no [hooks](hooks.md) |
| `--trust-hooks` | Run this project's hooks without approval, for this run only |
| `--mcp-config <file>` | Also start the [MCP servers](mcp.md) in this file (repeatable) |
| `--no-mcp` | Start no MCP servers |
| `--trust-project-mcp` | Start this project's MCP servers (`.mcp.json`) without approval, for this run only |
| `--compat` / `--no-compat` | Force Anthropic compatible mode on or off |
| `--plain` | Interactive mode as plain lines, without the TUI |
| `--banner` | Print the start-screen portrait and exit |
| `-v, --version` | Print the version and exit |
| `-h, --help` | Show the help and exit |

A bad flag or value stops pure with exit status 2 and a one-line message, such as
`pure: --effort must be one of minimal, low, medium, high, xhigh, max (got "huge")`.

## Environment variables

### pure

| Variable | Effect |
|---|---|
| `PURE_PROVIDER` | Provider, as `--provider` |
| `PURE_MODEL` | Model, as `-m`; may carry a provider prefix |
| `PURE_EFFORT` | Effort, as `-e` |
| `PURE_HOME` | pure's directory, instead of `~/.pure` |
| `PURE_PASS_ENV` | Comma-separated variable names shell commands may see, added to `--pass-env` |
| `PURE_MCP_WAIT` | Seconds after the start, or a reload, that a task of [`--rpc`](json-and-rpc.md) still waits for [MCP servers](mcp.md): 0 to 3600, default 10 |
| `PURE_COMPAT` | `1` turns on Anthropic compatible mode |
| `PURE_THEME` | `dark`, `light`, `ansi` (the terminal's 16 colours), `none` (no colour), or `auto` |
| `PURE_THINKING` | `full`, `brief` or `hide`: how the TUI shows thinking, over the config |
| `PURE_REDUCED_MOTION` | Any value but `0` turns off the shimmer on the status verb; the spinner stays |
| `PURE_BANNER` | `full` shows the ASCII portrait instead of the card (from 110 columns); `off` or `small` keeps the start screen to one line |
| `PURE_NO_BANNER` | Any value: same as `PURE_BANNER=off` |
| `PURE_DEBUG_FRAMES` | `1` logs TUI frame times and bytes written to `pure-frames.log` in the temp directory; a path logs there |

### Providers

| Variable | Used for |
|---|---|
| `OPENAI_API_KEY` | `openai`; also `openai-compatible` |
| `OPENAI_BASE_URL` | Another Responses host for `openai`; the host for `openai-compatible` |
| `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN` | `anthropic` |
| `ANTHROPIC_BASE_URL` | An Anthropic-compatible endpoint |
| `ANTHROPIC_MODEL` | Model for `anthropic` when `-m` and `PURE_MODEL` are unset |
| `ANTHROPIC_PROFILE`, `ANTHROPIC_CONFIG_DIR` | Which `ant auth login` profile is used, and where it lives |

### Terminal and network

| Variable | Effect |
|---|---|
| `NO_COLOR` | No colour anywhere |
| `FORCE_COLOR` | `0` to `3`: the TUI's colour depth (none, 16, 256, truecolor) |
| `COLORTERM` | `truecolor` or `24bit` selects 24-bit colour |
| `COLORFGBG` | Light or dark background, when `PURE_THEME` and the settings file do not say |
| `TERM` | `dumb` selects plain mode; `*-256color` selects 256 colours; `linux` selects ASCII symbols |
| `LANG`, `LC_ALL`, `LC_CTYPE` | A locale that is not UTF-8 selects ASCII symbols (Linux, macOS) |
| `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` | Proxy, on Node 24 and later |
| `NODE_USE_ENV_PROXY` | `1` enables the proxy variables on Node 22.21 and later |

See [Windows and terminals](windows-and-terminals.md) for how colour, symbols and keys are detected.

## pure's directory

Everything pure keeps is under `~/.pure` (or `PURE_HOME`):

| Path | Contents |
|---|---|
| `config.json` | User settings |
| `AGENTS.md` | Your own [instructions](instructions.md), in every project |
| `memory.md` | Your [memory](memory.md) for all projects |
| `projects/<project>/memory.md` | Your memory for one project |
| `skills/` | Your own [skills](skills.md) |
| `hook-approvals.json` | The project [hooks](hooks.md) you approved, by project |
| `mcp.json` | Your [MCP servers](mcp.md) |
| `mcp-approvals.json` | The project MCP servers you approved, by repository |
| `mcp-output/` | MCP tool outputs too long to show in full; removed after 7 days, so a resumed conversation can name a file that is gone |
| `command-output/` | What [background commands](permissions-and-security.md#background-commands) printed, by session; removed after 7 days |
| `credentials.json` | Keys (and endpoints set with `/provider`), only when you chose to save them in the first-run setup or `/provider` |
| `history.jsonl` | Prompt history, one JSON string per line |
| `sessions/<project>/` | Saved conversations; see [Sessions](sessions.md) |

Delete any of them to reset it.

While `edit` or `write` changes a file, a small file with the number of the process stands for it in `pure-locks` in the
temporary folder (`pure-locks-<user id>` on Linux and macOS), so that another agent waits. It goes with the change.
