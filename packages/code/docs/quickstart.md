# Quickstart

## Requirements

- Node.js 20 or later. Proxy variables (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`) work out of the box on
  Node 24 and later; see [Providers and models](providers-and-models.md#proxies).
- An API key for one provider: OpenAI, Volcengine Ark, Anthropic, or any host that speaks the OpenAI Chat
  Completions API.
- `git`, optional: the `@` file list uses `git ls-files` when the directory is a git work tree.

## Build from source

Pure Code is not published to npm yet. Build it from the repository:

```sh
git clone https://github.com/pixelieee/pure-agent.git
cd pure-agent
npm ci --ignore-scripts
npm run build
node packages/code/dist/cli.js --help
```

The command is `packages/code/dist/cli.js`. To call it as `pure`, add an alias or a small wrapper script
on your `PATH`:

```sh
alias pure="node $PWD/packages/code/dist/cli.js"          # bash, zsh
```

```powershell
function pure { node "$PWD\packages\code\dist\cli.js" @args }   # PowerShell profile; use the full path
```

The rest of these pages write `pure`.

## Set a key

Set the variable for the provider you use. pure reads it from the environment.

| Provider | Variable |
|---|---|
| OpenAI | `OPENAI_API_KEY` |
| Volcengine Ark | `ARK_API_KEY` (and `ARK_BASE_URL` if you use your own Ark endpoint or gateway) |
| Anthropic | `ANTHROPIC_API_KEY`, or a profile from `ant auth login` |

```sh
export OPENAI_API_KEY="<your key>"          # bash, zsh: put it in ~/.bashrc or ~/.zshrc
```

```powershell
setx OPENAI_API_KEY "<your key>"            # Windows: for your account; open a new terminal after
```

With several keys set and no provider chosen, pure picks Anthropic first, then Ark, then OpenAI. Pick one with
`--provider` or `PURE_PROVIDER`; see [Providers and models](providers-and-models.md).

### No key yet

Start `pure` with no key set and it opens a short setup instead of the prompt:

1. Choose Volcengine Ark, OpenAI or Anthropic.
2. Choose how pure gets the key:
   - **I'll set it myself** (recommended): pure prints the command for your platform and quits.
   - **Paste it now, for this session only**: kept in memory, nothing written to disk.
   - **Paste it now and save it**: written to `~/.pure/credentials.json`, readable only by you (mode 0600
     on Linux and macOS; on Windows the file is in your user profile).
3. Pick the default model. pure saves the provider and model to `~/.pure/config.json`.

A variable in the environment always wins over a saved key.

## First session

Run `pure` in the project you want to work on:

```sh
cd my-project
pure
```

The start screen shows the model, the provider, the effort, the working directory, the tools and the
approval mode. Type a request and press Enter:

```
❯ add a --verbose flag to the CLI and a test for it
```

pure streams its answer and shows each tool call as a card. Before it edits a file or runs a command it
asks:

```
Run this command?
  $ npm test

❯ 1. Yes
  2. Yes, always for 'npm test' this session
  3. No, tell pure why
```

Press `y`, `a` or `n` (or `1`, `2`, `3`). Press `?` on an empty input for the key list, and `/` for the
commands. Ctrl+C twice, `/exit` or Ctrl+D on an empty input quits. pure prints how to come back:

```
resume with: pure -c
```

## One task from the shell

Pass the task as an argument. pure runs it, prints the result and exits:

```sh
pure "explain what src/index.ts exports"
cat task.md | pure
```

With no task argument, pure reads the task from stdin when stdin is not a terminal. An argument wins:
stdin is then not read. Without a terminal to ask in, edits and commands are denied unless you allow
them:

```sh
pure --allow write "fix the typo in README.md"
pure --yes "run the tests and fix what fails"      # writes and commands, no questions
```

Exit status: `0` finished, `1` error or stopped early (max turns, refusal, max tokens), `130`
interrupted, `2` bad arguments.

## Next

- [Using the TUI](usage.md) for the interactive session in depth.
- [Key bindings](keybindings.md) for queueing, steering and interrupting a running task.
- [Permissions and security](permissions-and-security.md) before you use `--yes`.
